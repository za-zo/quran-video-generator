"""Background auto-post worker (Buffer social publishing lane).

Runs inside the scheduler worker process (see ``worker/scheduler.py``) and
publishes *generated* videos — the successful slice outputs — to the social
channels connected in the operator's Buffer account (TikTok / Instagram /
Facebook), so posting no longer has to be done by hand.

Control flow (mirrors the production scheduler)
------------------------------------------------
1. The webapp (``/auto-post`` page) writes the settings to the
   ``autopost_config`` collection: enabled toggle, interval (minutes), max
   concurrent posts, platform target, caption, post mode, Buffer API key.
2. Manual posts are inserted by the webapp (``POST /api/auto-post/run-now``)
   as execution documents with ``kind: "post"`` and status ``queued``.
3. This worker (one tick per scheduler poll):
   * heartbeats on ``autopost_config`` so the webapp can show online status;
   * when enabled and ``next_post_at`` is due, queues an ``auto`` post and
     advances ``next_post_at`` by the interval;
   * claims queued posts atomically and runs up to ``max_concurrent_posts``
     in parallel (lightweight HTTP work — threads, not subprocesses);
   * each run: resolves the platform → channel → claims a random **unposted,
     non-bad** video (atomic ``findOneAndUpdate`` so concurrent runs can
     never pick the same video) → uploads it to Buffer by URL → creates the
     post → marks the video as posted.

Collections
-----------
``autopost_config``   – single doc (``_id: "global"``): settings + next_post_at
                        + heartbeat / last auto post bookkeeping.
``executions``        – post runs are docs with ``kind: "post"`` (pipeline
                        runs have no ``kind`` field).
``execution_logs``    – same live-log mechanism as pipeline runs.
``execution_slices``  – claimed via ``post_claim``; on success the slice is
                        marked ``posted_in`` (+ ``posted_platform``,
                        ``buffer_post_id``, ``posted_at``).

Platform selection
------------------
``platform_target`` picks where each post goes:
  * ``tiktok`` / ``instagram`` / ``facebook`` — every post goes there;
  * ``random`` — each post goes to the platform (among the connected
    channels) with the **fewest posts so far**, so content spreads evenly.
Channels themselves are connected inside Buffer (publish.buffer.com) —
the personal API key can only list them, not connect them.
"""

from __future__ import annotations

import os
import random
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone as _timezone
from typing import Any

from bson import ObjectId
from pymongo.database import Database

from src.utils.logger import get_logger
from worker.buffer_client import BufferAPIError, BufferClient

log = get_logger("worker.poster")

# --- Constants ----------------------------------------------------------------

CONFIG_ID = "global"
POST_KIND = "post"

SUPPORTED_PLATFORMS = ("tiktok", "instagram", "facebook")
PLATFORM_TARGETS = ("random",) + SUPPORTED_PLATFORMS
POST_MODES = ("now", "queue", "draft")

MAX_LOG_LINES = 5000
MAX_LINE_CHARS = 4000
SAMPLE_CANDIDATES = 10          # how many random candidates to pre-draw
DEFAULT_MAX_POST_SECONDS = 900  # hard cap per post execution (15 min)
WATCHDOG_STALE_SECONDS = 180    # running post without a live handle → failed
CHANNELS_CACHE_TTL = 300.0      # seconds to remember the Buffer channel list
MAX_CAPTION_CHARS = 2200        # keep captions within platform limits

# Used when neither the manual run nor the config defines a caption, so a
# published Quran video always carries a fitting caption (validated against
# the live Buffer API during the end-to-end post test).
DEFAULT_CAPTION = (
    "Take a moment to listen — the Quran is a reminder for every heart 🤲\n"
    "Share it with someone who needs it today.\n\n"
    "#quran #quranrecitation #islam #muslim #islamicreminder #quranvibes"
)

DEFAULT_CONFIG: dict[str, Any] = {
    "_id": CONFIG_ID,
    "enabled": False,
    "interval_minutes": 60,          # same default as auto-run (1h)
    "max_concurrent_posts": 1,      # user requirement: 1 by default
    "platform_target": "random",
    "caption": "",
    "post_mode": "now",
    "buffer_api_key": "",            # falls back to env BUFFER_API_KEY
    "next_post_at": None,
    "last_auto_post_at": None,
    "last_auto_post_id": None,
    "last_heartbeat_at": None,
    "worker_id": None,
    "updated_at": None,
}


def utcnow() -> datetime:
    """Naive-UTC now (Mongo stores naive UTC; keeps comparisons consistent)."""
    return datetime.now(_timezone.utc).replace(tzinfo=None)


def ts() -> str:
    return datetime.now().strftime("%H:%M:%S")


def _naive(dt: Any) -> datetime | None:
    if dt is None or dt == "":
        return None
    if isinstance(dt, str):
        try:
            dt = datetime.fromisoformat(dt.replace("Z", "+00:00"))
        except ValueError:
            return None
    if isinstance(dt, datetime):
        if dt.tzinfo is not None:
            dt = dt.astimezone(tz=_timezone.utc).replace(tzinfo=None)
        return dt
    return None


class _PostCanceled(Exception):
    """Raised inside a post thread when the operator cancels the run."""


class _NoVideoAvailable(Exception):
    """No eligible (unposted, non-bad) video left to post."""


# --- Post handle ---------------------------------------------------------------

class PostHandle:
    """Bookkeeping for one active post execution (owned by one thread)."""

    def __init__(self, execution_id: str, label: str, budget_seconds: float) -> None:
        self.execution_id = execution_id
        self.label = label
        self.budget = budget_seconds
        self.started_monotonic = time.monotonic()
        self.deadline = self.started_monotonic + budget_seconds
        self.thread: threading.Thread | None = None
        self.stop = threading.Event()       # set on cancel / shutdown / timeout
        self.claimed_slice_id: ObjectId | None = None

    def check_alive(self) -> None:
        """Raise if the run was canceled or blew its deadline."""
        if self.stop.is_set():
            raise _PostCanceled()
        if time.monotonic() > self.deadline:
            raise TimeoutError(
                f"post execution exceeded its {int(self.budget)}s budget"
            )


# --- Worker ---------------------------------------------------------------------

class AutoPostWorker:
    """The Buffer publishing lane — ticked from the scheduler main loop."""

    def __init__(self, db: Database, *, max_post_seconds: int | None = None) -> None:
        self.db = db
        self.config = db["autopost_config"]
        self.executions = db["executions"]
        self.logs = db["execution_logs"]
        self.slices = db["execution_slices"]
        self.max_post_seconds = max_post_seconds or int(
            os.environ.get("QVG_WORKER_MAX_POST_SECONDS") or DEFAULT_MAX_POST_SECONDS
        )
        self.worker_id = f"{os.uname().nodename}:{os.getpid()}:{uuid.uuid4().hex[:6]}"
        self._handles: dict[str, PostHandle] = {}
        self._channels_cache: tuple[float, list[dict[str, Any]]] = (0.0, [])

    # --- Public API -----------------------------------------------------------

    def tick(self) -> None:
        cfg = self._load_config()
        self._heartbeat()
        self._reap()
        self._recover_orphans()
        self._handle_cancels()
        self._watchdogs()

        max_concurrent = self._clamp_max_concurrent(cfg.get("max_concurrent_posts"))
        slots = max(0, max_concurrent - len(self._handles))

        if cfg.get("enabled"):
            self._maybe_schedule_auto(cfg, slots)

        self._start_queued(max(0, max_concurrent - len(self._handles)))

    def shutdown(self) -> None:
        """Graceful stop: cancel live posts, join threads, mark them canceled."""
        for handle in self._handles.values():
            handle.stop.set()
        deadline = time.monotonic() + 10
        for handle in self._handles.values():
            if handle.thread is not None:
                handle.thread.join(max(0.1, deadline - time.monotonic()))
        for handle in self._handles.values():
            self.executions.update_one(
                {"_id": ObjectId(handle.execution_id),
                 "status": {"$in": ["queued", "starting", "running"]}},
                {"$set": {"status": "canceled", "completed_at": utcnow(),
                          "cancel_requested": False,
                          "error_message": "worker shut down while the post was active"}},
            )
            self._release_claim(handle)
        self._heartbeat()

    def recover_stale(self) -> None:
        """Self-heal after a container restart: orphaned post runs → failed."""
        query = {"kind": POST_KIND, "status": {"$in": ["running", "starting"]},
                 "trigger": {"$in": ["auto", "manual"]}}
        for doc in self.executions.find(query):
            self.executions.update_one(
                {"_id": doc["_id"]},
                {"$set": {
                    "status": "failed",
                    "completed_at": utcnow(),
                    "error_message": "worker restarted while the post was active (process lost)",
                }},
            )
            self._append_logs(str(doc["_id"]), [
                f"{ts()}  [worker] container restarted while this post was active — marked failed",
            ])
            self._release_claim_by_execution(str(doc["_id"]))
            log.warning("recovered orphaned post %s -> failed", doc.get("run_label") or doc["_id"])

    # --- Config -----------------------------------------------------------------

    def _load_config(self) -> dict[str, Any]:
        doc = self.config.find_one({"_id": CONFIG_ID})
        if doc is None:
            doc = dict(DEFAULT_CONFIG)
            try:
                self.config.insert_one(doc)
                log.info("created default autopost_config (auto-post disabled)")
            except Exception:
                # Lost an insert race with the webapp (it creates the same
                # doc) — the doc now exists, just re-read it.
                doc = self.config.find_one({"_id": CONFIG_ID}) or doc
        missing = {k: v for k, v in DEFAULT_CONFIG.items() if k not in doc and k != "_id"}
        if missing:
            self.config.update_one({"_id": CONFIG_ID}, {"$set": missing})
            doc.update(missing)
        # Sanitize enum-ish fields (forward compatibility).
        if doc.get("platform_target") not in PLATFORM_TARGETS:
            self.config.update_one({"_id": CONFIG_ID}, {"$set": {"platform_target": "random"}})
            doc["platform_target"] = "random"
        if doc.get("post_mode") not in POST_MODES:
            self.config.update_one({"_id": CONFIG_ID}, {"$set": {"post_mode": "now"}})
            doc["post_mode"] = "now"
        # Direct publishing only: queue/draft were removed from the UI, so
        # any legacy value still stored in the DB is normalized to "now" —
        # every post must go live on the page immediately (shareNow).
        if doc.get("post_mode") != "now":
            self.config.update_one({"_id": CONFIG_ID}, {"$set": {"post_mode": "now"}})
            doc["post_mode"] = "now"
        return doc

    def _heartbeat(self) -> None:
        self.config.update_one(
            {"_id": CONFIG_ID},
            {"$set": {"last_heartbeat_at": utcnow(), "worker_id": self.worker_id}},
        )
        for handle in list(self._handles.values()):
            self.executions.update_one(
                {"_id": ObjectId(handle.execution_id), "status": "running"},
                {"$set": {"heartbeat_at": utcnow()}},
            )

    @staticmethod
    def _clamp_max_concurrent(value: Any) -> int:
        try:
            n = int(value)
        except (TypeError, ValueError):
            n = 1
        return max(1, min(10, n))

    # --- Scheduling ----------------------------------------------------------------

    def _maybe_schedule_auto(self, cfg: dict[str, Any], slots: int) -> None:
        next_at = _naive(cfg.get("next_post_at"))
        if next_at is None:
            # Defensive re-arm (e.g. enabled directly in the DB).
            self._advance_next_post(interval_minutes=cfg.get("interval_minutes"))
            return
        now = utcnow()
        if next_at > now:
            return
        if slots <= 0:
            return  # due but busy — retry on a later tick
        doc = self._queue_execution(
            trigger="auto",
            params={
                "platform": cfg.get("platform_target") or "random",
                "caption": cfg.get("caption") or "",
                "post_mode": cfg.get("post_mode") or "now",
            },
        )
        self._advance_next_post(interval_minutes=cfg.get("interval_minutes"), started_run=doc)
        log.info("scheduled auto post queued: %s", doc.get("run_label"))

    def _advance_next_post(self, *, interval_minutes: Any,
                           started_run: dict | None = None) -> None:
        interval = 60
        try:
            interval = max(1, int(interval_minutes))
        except (TypeError, ValueError):
            pass
        now = utcnow()
        self.config.update_one(
            {"_id": CONFIG_ID},
            {"$set": {
                "next_post_at": now.replace(microsecond=0) + timedelta(minutes=interval),
                **({"last_auto_post_at": now, "last_auto_post_id": str(started_run["_id"])}
                   if started_run else {}),
            }},
        )

    def _queue_execution(self, *, trigger: str, params: dict[str, Any]) -> dict:
        """Insert a queued post execution doc + its (empty) log doc."""
        platform = params.get("platform") or "random"
        if platform not in PLATFORM_TARGETS:
            platform = "random"
        mode = params.get("post_mode") or "now"
        if mode not in POST_MODES:
            mode = "now"
        caption = str(params.get("caption") or "")[:MAX_CAPTION_CHARS]
        oid = ObjectId()
        label = f"post-{utcnow():%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:4]}"
        now = utcnow()
        doc = {
            "_id": oid,
            "kind": POST_KIND,
            "status": "queued",
            "trigger": trigger,
            "run_label": label,
            "github_run_id": label,
            "params": {"platform": platform, "caption": caption, "post_mode": mode},
            "created_at": now,
            "started_at": None,
            "completed_at": None,
            "success_count": 0,
            "failed_count": 0,
            "total_slices": 0,
            "cancel_requested": False,
            "pid": None,
            "heartbeat_at": None,
        }
        self.executions.insert_one(doc)
        self._append_logs(str(oid), [f"{ts()}  [worker] post queued ({trigger})"])
        return doc

    # --- Queue processing ---------------------------------------------------------

    def _start_queued(self, slots: int) -> None:
        if slots <= 0:
            return
        docs = list(self.executions.find(
            {"status": "queued", "kind": POST_KIND}
        ).sort("created_at", 1).limit(slots))
        for doc in docs:
            execution_id = str(doc["_id"])
            if execution_id in self._handles:
                continue
            claimed = self.executions.update_one(
                {"_id": doc["_id"], "status": "queued", "kind": POST_KIND},
                {"$set": {"status": "starting", "heartbeat_at": utcnow()}},
            )
            if claimed.matched_count != 1:
                continue
            if doc.get("cancel_requested"):
                self._cancel_execution(execution_id, "canceled before start")
                continue
            handle = PostHandle(
                execution_id,
                doc.get("run_label") or execution_id[-8:],
                self.max_post_seconds,
            )
            thread = threading.Thread(
                target=self._run_post, args=(handle,), name=f"post-{execution_id[-6:]}",
                daemon=True,
            )
            handle.thread = thread
            self._handles[execution_id] = handle
            thread.start()

    # --- The post itself -------------------------------------------------------------

    def _run_post(self, handle: PostHandle) -> None:
        execution_id = handle.execution_id
        try:
            try:
                self._execute_post(handle)
            except _NoVideoAvailable:
                self._append_logs(execution_id, [
                    f"{ts()}  [worker] no unposted video available — nothing to post "
                    "(generate more videos, or clear some posted_in marks on /outputs)",
                ])
                self._finalize(handle, status="skipped",
                               error="no unposted video available")
                return
            self._finalize(handle, status="success")
        except _PostCanceled:
            # Release the claim BEFORE the final status lands, so the video
            # is available again the moment the run looks finished.
            self._release_claim(handle)
            self._finalize(handle, status="canceled", error="canceled by operator")
        except TimeoutError as exc:
            self._release_claim(handle)
            self._finalize(handle, status="failed", error=f"post timed out: {exc}")
        except BufferAPIError as exc:
            self._release_claim(handle)
            self._finalize(handle, status="failed", error=str(exc))
        except Exception as exc:  # noqa: BLE001 — last resort: never crash the worker
            log.exception("post %s crashed", handle.label)
            self._release_claim(handle)
            self._finalize(handle, status="failed", error=f"unexpected error: {exc}")
        finally:
            # Safety net: no-op when the claim was already released above
            # (or on success — the slice update already cleared it).
            self._release_claim(handle)

    def _execute_post(self, handle: PostHandle) -> None:
        execution_id = handle.execution_id
        oid = ObjectId(execution_id)
        doc = self.executions.find_one({"_id": oid})
        params = (doc or {}).get("params") or {}
        handle.check_alive()

        # 1. API key (config doc, else env).
        cfg = self._load_config()
        api_key = str(cfg.get("buffer_api_key") or "").strip() \
            or os.environ.get("BUFFER_API_KEY", "")
        if not api_key:
            raise BufferAPIError(
                "no Buffer API key configured — paste one in Auto Post → Buffer connection"
            )
        client = BufferClient(api_key)
        self._append_logs(execution_id, [
            f"{ts()}  [worker] starting post execution",
            f"{ts()}  [worker] target platform: {params.get('platform') or 'random'}"
            f" · mode: {params.get('post_mode') or 'now'}",
        ])
        self.executions.update_one(
            {"_id": oid, "status": {"$in": ["starting", "running"]}},
            {"$set": {"status": "running", "started_at": utcnow(), "heartbeat_at": utcnow()}},
        )

        # 2. Organizations / channels.
        orgs = client.get_organizations()
        if not orgs:
            raise BufferAPIError(
                "this Buffer key sees no organization — connect a channel in Buffer first"
            )
        org = orgs[0]
        channels = self._channels_for(client, org["id"])
        handle.check_alive()
        if not channels:
            raise BufferAPIError(
                "no channels connected in Buffer — connect TikTok/Instagram/Facebook "
                "in publish.buffer.com → Channels first"
            )
        services = {str(c.get("service") or "").lower() for c in channels}
        supported = [p for p in SUPPORTED_PLATFORMS if p in services]
        if not supported:
            raise BufferAPIError(
                "none of the connected Buffer channels is TikTok / Instagram / Facebook "
                f"(found: {', '.join(sorted(services)) or 'none'})"
            )

        # 3. Platform choice.
        platform = params.get("platform") or "random"
        if platform == "random":
            counts = {p: self.slices.count_documents({"posted_platform": p}) for p in supported}
            platform = min(supported, key=lambda p: (counts[p], random.random()))
            self._append_logs(execution_id, [
                f"{ts()}  [worker] random → least-posted platform: {platform} "
                f"({', '.join(f'{p}={counts[p]}' for p in supported)})",
            ])
        elif platform not in services:
            raise BufferAPIError(
                f"no Buffer channel connected for '{platform}' "
                f"(connected: {', '.join(sorted(services))})"
            )
        handle.check_alive()

        # 4. Channel choice (least-used channel of that platform).
        platform_channels = [c for c in channels
                             if str(c.get("service") or "").lower() == platform]
        channel = min(
            platform_channels,
            key=lambda c: (
                self.slices.count_documents({"buffer_channel_id": c["id"]}),
                random.random(),
            ),
        )
        channel_name = str(channel.get("name") or platform)
        self._append_logs(execution_id, [
            f"{ts()}  [worker] channel: {channel_name} ({platform}, id {channel['id']})",
        ])

        # 5. Claim a random unposted, non-bad video — atomic findOneAndUpdate
        #    so concurrent executions can never take the same video.
        slice_doc = self._claim_next_unposted(execution_id)
        handle.claimed_slice_id = slice_doc["_id"]
        handle.check_alive()
        video_url = (slice_doc.get("output") or {}).get("cloudinary_url") or ""
        if not video_url:
            raise BufferAPIError("claimed video has no cloudinary_url")
        self._append_logs(execution_id, [
            f"{ts()}  [worker] claimed video slice {slice_doc['_id']} ({video_url})",
        ])
        self.executions.update_one(
            {"_id": oid}, {"$set": {"total_slices": 1}},
        )

        # 6. Caption (manual override → config global; placeholders resolved).
        #    An empty caption everywhere falls back to DEFAULT_CAPTION so the
        #    published video always carries a fitting Quran caption.
        caption = self._resolve_caption(
            str(params.get("caption") or "").strip() or str(cfg.get("caption") or ""),
            slice_doc,
        ) or DEFAULT_CAPTION
        if caption:
            self._append_logs(execution_id, [f"{ts()}  [worker] caption: {caption[:160]}"])

        # 7. Upload the video to Buffer by URL, wait until ready.
        handle.check_alive()
        self._append_logs(execution_id, [
            f"{ts()}  [worker] uploading video to Buffer by URL…",
        ])
        asset = client.upload_video_from_url(
            url=video_url, name=f"qvg-{slice_doc['_id']}.mp4", organization_id=org["id"]
        )
        asset_id = asset["id"]
        if asset.get("status") != "ready":
            self._append_logs(execution_id, [
                f"{ts()}  [worker] asset {asset_id} processing — waiting for Buffer…",
            ])
            client.wait_asset_ready(
                organization_id=org["id"],
                asset_id=asset_id,
                timeout_s=min(self.max_post_seconds, 300.0),
                should_stop=handle.stop.is_set,
                on_poll=lambda d: self._append_logs(execution_id, [
                    f"{ts()}  [worker] still processing — next check in {int(d)}s",
                ]),
            )
        self._append_logs(execution_id, [
            f"{ts()}  [worker] upload ready (asset {asset_id})",
        ])
        handle.check_alive()

        # 8. Create the post — published DIRECTLY on the page (shareNow);
        #    the service drives Buffer's required per-platform metadata
        #    (Instagram rejects posts without metadata.instagram.type).
        post = client.create_post(
            channel_id=channel["id"],
            text=caption,
            video_asset_id=asset_id,
            service=str(channel.get("service") or ""),
            mode=params.get("post_mode") or cfg.get("post_mode") or "now",
        )
        post_id = str(post.get("id") or "")
        due_at = str(post.get("dueAt") or "")
        self._append_logs(execution_id, [
            f"{ts()}  [worker] ✓ Buffer post created (id {post_id}"
            + (f", due {due_at}" if due_at else "") + ")",
        ])

        # 9. Mark the video as used/posted.
        now = utcnow()
        self.slices.update_one(
            {"_id": slice_doc["_id"]},
            {"$set": {
                "posted_in": channel_name,
                "posted_platform": platform,
                "buffer_post_id": post_id,
                "buffer_channel_id": channel["id"],
                "buffer_due_at": due_at or None,
                "posted_at": now,
            }, "$unset": {"post_claim": ""}},
        )
        handle.claimed_slice_id = None
        self.executions.update_one(
            {"_id": oid},
            {"$set": {"success_count": 1, "posted_platform": platform,
                      "posted_in": channel_name, "buffer_post_id": post_id}},
        )
        log.info("post %s published: %s on %s", handle.label, post_id, platform)

    # --- Buffer helpers ---------------------------------------------------------------

    def _channels_for(self, client: BufferClient, organization_id: str) -> list[dict[str, Any]]:
        """Channel list with a short cache (the list is read on every post)."""
        cached_at, cached = self._channels_cache
        if cached and time.monotonic() - cached_at < CHANNELS_CACHE_TTL:
            return cached
        channels = client.get_channels(organization_id)
        self._channels_cache = (time.monotonic(), channels)
        return channels

    def _resolve_caption(self, template: str, slice_doc: dict[str, Any]) -> str:
        """Resolve caption placeholders: {{audio_name}}, {{video_url}}."""
        caption = template.strip()[:MAX_CAPTION_CHARS]
        if "{{" not in caption:
            return caption
        audio_name = ""
        audio_id = slice_doc.get("audio_id")
        if audio_id is not None:
            try:
                audio = self.db["audios"].find_one({"_id": ObjectId(audio_id)})
            except Exception:
                audio = None
            if audio:
                audio_name = str(audio.get("name") or "")
        video_url = (slice_doc.get("output") or {}).get("cloudinary_url") or ""
        for token, value in (("audio_name", audio_name), ("video_url", video_url)):
            caption = caption.replace("{{" + token + "}}", value)
            caption = caption.replace("{{ " + token + " }}", value)
        return caption

    # --- Video claiming ---------------------------------------------------------------

    def _candidate_filter(self) -> dict[str, Any]:
        """Videos eligible for posting: successful output, not bad, never
        posted (posted_in empty), and not claimed by another running post."""
        return {
            "status": "success",
            "output": {"$ne": None},
            "bad_result": {"$ne": True},
            "post_claim": {"$exists": False},
            "$or": [
                {"posted_in": {"$exists": False}},
                {"posted_in": None},
                {"posted_in": ""},
            ],
        }

    def _claim_next_unposted(self, execution_id: str) -> dict[str, Any]:
        """Claim one random eligible video — race-safe via findOneAndUpdate.

        Draws a handful of random candidates (Mongo ``$sample``), then
        atomically claims the first one that still matches the eligibility
        filter. Two concurrent executions can therefore never claim the
        same video: the loser's update simply matches nothing.
        """
        base = self._candidate_filter()
        or_clause = base.pop("$or", None)
        candidates: list[dict[str, Any]] = []
        try:
            candidates = list(self.slices.aggregate(
                [{"$match": dict(base, **({"$or": or_clause} if or_clause else {}))},
                 {"$sample": {"size": SAMPLE_CANDIDATES}}]
            ))
        except Exception:
            # Aggregate/$sample unavailable (e.g. mongomock in tests):
            # fall back to a scan + Python-side shuffle.
            docs = list(self.slices.find(dict(base, **({"$or": or_clause} if or_clause else {}))))
            random.shuffle(docs)
            candidates = docs[:SAMPLE_CANDIDATES]

        for cand in candidates:
            query: dict[str, Any] = {"$and": [{"_id": cand["_id"]}]}
            if or_clause:
                query["$and"].append({"$or": or_clause})
            query["$and"].append(base)
            claimed = self.slices.find_one_and_update(
                query,
                {"$set": {"post_claim": {
                    "execution_id": execution_id, "claimed_at": utcnow(),
                }}},
            )
            if claimed is not None:
                return claimed

        raise _NoVideoAvailable()

    # --- Cancel / watchdog / recovery ---------------------------------------------------

    def _handle_cancels(self) -> None:
        # Queued + cancel_requested: never started — cancel directly.
        for doc in self.executions.find(
            {"status": "queued", "kind": POST_KIND, "cancel_requested": True}
        ):
            self._cancel_execution(str(doc["_id"]), "canceled before start")
        # Running + cancel_requested: signal the thread (it exits at the next
        # checkpoint) — the thread itself finalizes the execution.
        for handle in self._handles.values():
            if handle.stop.is_set():
                continue
            doc = self.executions.find_one(
                {"_id": ObjectId(handle.execution_id)}, {"cancel_requested": 1},
            )
            if doc and doc.get("cancel_requested"):
                handle.stop.set()
                self._append_logs(handle.execution_id, [
                    f"{ts()}  [worker] cancel requested — stopping the post",
                ])

    def _watchdogs(self) -> None:
        """Deadline enforcement: signal over-budget threads; fail zombies."""
        for handle in self._handles.values():
            if not handle.stop.is_set() and time.monotonic() > handle.deadline:
                handle.stop.set()
                self._append_logs(handle.execution_id, [
                    f"{ts()}  [worker] post exceeded its {int(handle.budget)}s budget — stopping",
                ])

    def _recover_orphans(self) -> None:
        """Mark post runs that are running/starting but have no live thread
        here (container restart, crashed tick) as failed — unless they are
        our own handles (those heartbeat normally)."""
        known = {h.execution_id for h in self._handles.values()}
        query = {"kind": POST_KIND,
                 "status": {"$in": ["running", "starting"]}}
        for doc in self.executions.find(query):
            execution_id = str(doc["_id"])
            if execution_id in known:
                continue
            heartbeat = _naive(doc.get("heartbeat_at") or doc.get("started_at"))
            if heartbeat is not None and (utcnow() - heartbeat).total_seconds() < WATCHDOG_STALE_SECONDS:
                continue  # might belong to another fresh worker instance
            self.executions.update_one(
                {"_id": doc["_id"]},
                {"$set": {
                    "status": "failed",
                    "completed_at": utcnow(),
                    "error_message": "post run lost its worker (no fresh heartbeat)",
                }},
            )
            self._append_logs(execution_id, [
                f"{ts()}  [worker] no heartbeat for this post — marked failed",
            ])
            self._release_claim_by_execution(execution_id)

    def _reap(self) -> None:
        for execution_id, handle in list(self._handles.items()):
            if handle.thread is not None and not handle.thread.is_alive():
                del self._handles[execution_id]

    # --- Finalize / claims ---------------------------------------------------------------

    def _finalize(self, handle: PostHandle, *, status: str, error: str | None = None) -> None:
        oid = ObjectId(handle.execution_id)
        updates: dict[str, Any] = {
            "$set": {
                "status": status,
                "completed_at": utcnow(),
                "cancel_requested": False,
                "heartbeat_at": utcnow(),
            },
        }
        if error:
            updates["$set"]["error_message"] = error[:4000]
        self.executions.update_one(
            {"_id": oid, "status": {"$in": ["queued", "starting", "running"]}},
            updates,
        )
        icon = {"success": "✓", "failed": "✗", "canceled": "⊘", "skipped": "—"}.get(status, "·")
        self._append_logs(handle.execution_id, [
            f"{ts()}  [worker] post {icon} {status}"
            + (f" — {error}" if error else ""),
        ])
        log.info("post %s finalized (status=%s)", handle.label, status)

    def _release_claim(self, handle: PostHandle) -> None:
        """Release the video claim if the post did not complete cleanly."""
        if handle.claimed_slice_id is None:
            return
        self.slices.update_one(
            {"_id": handle.claimed_slice_id, "post_claim.execution_id": handle.execution_id},
            {"$unset": {"post_claim": ""}},
        )
        handle.claimed_slice_id = None

    def _release_claim_by_execution(self, execution_id: str) -> None:
        self.slices.update_many(
            {"post_claim.execution_id": execution_id},
            {"$unset": {"post_claim": ""}},
        )

    def _cancel_execution(self, execution_id: str, reason: str) -> None:
        self.executions.update_one(
            {"_id": ObjectId(execution_id),
             "status": {"$in": ["queued", "starting"]}},
            {"$set": {"status": "canceled", "completed_at": utcnow(),
                      "cancel_requested": False, "error_message": reason}},
        )
        self._append_logs(execution_id, [f"{ts()}  [worker] {reason}"])

    # --- Logging ---------------------------------------------------------------------------

    def _append_logs(self, execution_id: str, lines: list[str]) -> None:
        """Append log lines to execution_logs (upsert, capped to last N)."""
        if not lines:
            return
        try:
            oid = ObjectId(execution_id)
        except Exception:
            return
        lines = [ln[:MAX_LINE_CHARS] for ln in lines]
        now = utcnow()
        try:
            self.logs.update_one(
                {"_id": oid},
                {
                    "$push": {"lines": {"$each": lines, "$slice": -MAX_LOG_LINES}},
                    "$inc": {"line_count": len(lines)},
                    "$set": {"execution_id": oid, "updated_at": now},
                    "$setOnInsert": {"created_at": now, "truncated": False},
                },
                upsert=True,
            )
        except Exception:
            log.exception("failed to append logs for %s", execution_id)
