"""Background auto-post worker (Buffer social publishing lane).

Runs inside the scheduler worker process (see ``worker/scheduler.py``) and
publishes *generated* videos — the successful slice outputs — to the social
channels connected in the operator's Buffer account (TikTok / Instagram /
Facebook), so posting no longer has to be done by hand.

Control flow (mirrors the production scheduler)
------------------------------------------------
1. The webapp (``/auto-post`` page) writes the settings to the
   ``autopost_config`` collection: enabled toggle, interval (minutes), max
   concurrent posts, platform target, caption policy, Buffer API key.
2. Manual posts are inserted by the webapp (``POST /api/auto-post/run-now``)
   as execution documents with ``kind: "post"`` and status ``queued``.
3. This worker (one tick per scheduler poll):
   * heartbeats on ``autopost_config`` so the webapp can show online status;
   * when enabled and ``next_post_at`` is due, queues an ``auto`` post and
     advances ``next_post_at`` by the interval;
   * claims queued posts atomically and runs up to ``max_concurrent_posts``
     in parallel (lightweight HTTP work — threads, not subprocesses);
   * each run: resolves the target from the CACHED Buffer account info →
     resolves the category policy (random = the least-posted category that
     still has an eligible video, uncategorized outputs count as their own
     bucket; selected = the same rotation restricted to the selection) →
     claims a random **unposted, non-bad** video from that bucket (atomic
     ``findOneAndUpdate`` so concurrent runs can never pick the same
     video) → picks a caption (least-used) from the caption library →
     uploads the video to Buffer by URL → creates the post → marks the
     video as posted.

Quota-friendly design (Buffer free plan = ~1000 requests / 30 days)
--------------------------------------------------------------------
Account info (organizations, channels, ids) is fetched from Buffer ONCE by
the webapp's "Refresh from Buffer" button and cached in MongoDB
(``buffer_account``); this worker reads the cache and NEVER calls the
organizations / channels queries. Every Buffer request the worker makes is
recorded in ``buffer_request_logs`` (name, status, datetime). A typical
post therefore costs exactly 2 requests (upload + createPost), plus an
occasional asset-status poll for slow videos.

Collections
-----------
``autopost_config``     – single doc (``_id: "global"``): settings + next_post_at
                          + heartbeat / last auto post bookkeeping.
``executions``          – post runs are docs with ``kind: "post"`` (pipeline
                          runs have no ``kind`` field).
``execution_logs``      – same live-log mechanism as pipeline runs.
``execution_slices``    – claimed via ``post_claim``; on success the slice is
                          marked ``posted_in`` (format "Platform - Account"),
                          ``posted_platform``, ``buffer_post_id``,
                          ``posted_at``.
``buffer_account``      – cached Buffer organizations + channels (written by
                          the webapp Refresh button — the worker only reads).
``buffer_request_logs`` – one doc per Buffer API request (quota audit).
``captions``            – the caption library (unique name + text + usage).

Platform selection
------------------
``platform_target`` picks where each post goes:
  * ``random`` — each post goes to the platform (among the cached, supported
    channels) with the **fewest posts so far**, so content spreads evenly;
  * a Buffer channel id — every post goes to that exact channel ("TikTok -
    Coran TikTok" in the UI). Channel ids are validated against the cache.
Channels themselves are connected inside Buffer (publish.buffer.com) —
the personal API key can only list them, not connect them.

Caption selection
------------------
``caption_mode`` (``random`` | ``selected``) — resolved PER POST, with the
same precedence everywhere: the params snapshot on the execution (written by
the webapp's manual "Post now" popup) win over the saved config, and legacy
executions without caption fields fall back to the config doc:
  * ``random`` (default) — every post uses the caption with the fewest usages
    so far (ties broken randomly), spreading captions evenly;
  * ``selected`` — same least-used rule but restricted to the captions in
    ``selected_caption_ids`` (one id = always that caption).
A caption can NEVER be typed by hand: the caption text always comes from the
caption library (``/captions`` page). Any legacy ``caption`` param text is
ignored. There is NO built-in default caption anymore: when no caption is
available the post STOPS and nothing is published.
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
POST_MODES = ("now", "queue", "draft")
CAPTION_MODES = ("random", "selected")
CATEGORY_MODES = ("random", "selected")

# Display names used for "Platform - Account" labels (posted_in, request
# log names, execution records).
PLATFORM_DISPLAY_NAMES = {
    "tiktok": "TikTok",
    "instagram": "Instagram",
    "facebook": "Facebook",
}

MAX_LOG_LINES = 5000
MAX_LINE_CHARS = 4000
SAMPLE_CANDIDATES = 10          # how many random candidates to pre-draw
DEFAULT_MAX_POST_SECONDS = 900  # hard cap per post execution (15 min)
WATCHDOG_STALE_SECONDS = 180    # running post without a live handle → failed
MAX_CAPTION_CHARS = 2200        # keep captions within platform limits

DEFAULT_CONFIG: dict[str, Any] = {
    "_id": CONFIG_ID,
    "enabled": False,
    "interval_minutes": 60,          # same default as auto-run (1h)
    "max_concurrent_posts": 1,      # user requirement: 1 by default
    "platform_target": "random",      # "random" or a cached Buffer channel id
    "caption_mode": "random",          # random (least-used) | selected captions
    "selected_caption_ids": [],        # caption ids used when caption_mode=selected
    "category_mode": "random",          # random (least-posted) | selected categories
    "selected_category_ids": [],        # category ids used when category_mode=selected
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

    def __init__(self, message: str = "") -> None:
        super().__init__(message)
        self.message = message


class _NoCategorySelected(Exception):
    """category_mode "selected" but no valid category id remains."""


class _NoCaptionAvailable(Exception):
    """No caption available in the library (posting must stop)."""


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
        self.captions = db["captions"]
        self.categories = db["categories"]
        self.buffer_account = db["buffer_account"]
        self.request_logs = db["buffer_request_logs"]
        self.max_post_seconds = max_post_seconds or int(
            os.environ.get("QVG_WORKER_MAX_POST_SECONDS") or DEFAULT_MAX_POST_SECONDS
        )
        self.worker_id = f"{os.uname().nodename}:{os.getpid()}:{uuid.uuid4().hex[:6]}"
        self._handles: dict[str, PostHandle] = {}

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
        # platform_target: "random" or any channel id from the cached Buffer
        # account (validated at post time against the cache). A legacy
        # platform name saved by the old UI ("tiktok"…) can no longer
        # resolve to a channel id — normalize it to "random" (same intent:
        # the least-posted platform) so auto-post keeps working after the
        # upgrade instead of failing every run.
        target = str(doc.get("platform_target") or "random").strip() or "random"
        if target in SUPPORTED_PLATFORMS:
            log.warning(
                "legacy platform_target %r normalized to 'random' "
                "(pick a specific channel after Refresh)", target,
            )
            target = "random"
        if doc.get("platform_target") != target:
            self.config.update_one({"_id": CONFIG_ID}, {"$set": {"platform_target": target}})
            doc["platform_target"] = target
        if doc.get("post_mode") not in POST_MODES:
            self.config.update_one({"_id": CONFIG_ID}, {"$set": {"post_mode": "now"}})
            doc["post_mode"] = "now"
        if doc.get("caption_mode") not in CAPTION_MODES:
            self.config.update_one(
                {"_id": CONFIG_ID},
                {"$set": {"caption_mode": "random", "selected_caption_ids": []}},
            )
            doc["caption_mode"] = "random"
            doc["selected_caption_ids"] = []
        if not isinstance(doc.get("selected_caption_ids"), list):
            self.config.update_one(
                {"_id": CONFIG_ID}, {"$set": {"selected_caption_ids": []}}
            )
            doc["selected_caption_ids"] = []
        # Category policy (same shape as the caption policy). "random" =
        # the least-posted category rotation; "selected" = the same
        # rotation restricted to selected_category_ids.
        if doc.get("category_mode") not in CATEGORY_MODES:
            self.config.update_one(
                {"_id": CONFIG_ID},
                {"$set": {"category_mode": "random", "selected_category_ids": []}},
            )
            doc["category_mode"] = "random"
            doc["selected_category_ids"] = []
        if not isinstance(doc.get("selected_category_ids"), list):
            self.config.update_one(
                {"_id": CONFIG_ID}, {"$set": {"selected_category_ids": []}}
            )
            doc["selected_category_ids"] = []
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
                # Caption policy snapshot — resolved at post time against
                # the caption library (never a caption text).
                "caption_mode": cfg.get("caption_mode") or "random",
                "selected_caption_ids": [
                    str(x) for x in (cfg.get("selected_caption_ids") or [])
                ],
                "post_mode": cfg.get("post_mode") or "now",
                "category_mode": cfg.get("category_mode") or "random",
                "selected_category_ids": [
                    str(x) for x in (cfg.get("selected_category_ids") or [])
                ],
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
        # platform: "random" or a Buffer channel id (validated at post time
        # against the cached account info).
        platform = str(params.get("platform") or "random").strip() or "random"
        mode = params.get("post_mode") or "now"
        if mode not in POST_MODES:
            mode = "now"
        # Category policy ("random" least-posted rotation | "selected" ids).
        category_mode = str(params.get("category_mode") or "random").strip() or "random"
        if category_mode not in CATEGORY_MODES:
            category_mode = "random"
        selected_category_ids: list[str] = []
        for raw in (params.get("selected_category_ids") or []):
            value = str(raw)
            if value and value not in selected_category_ids:
                selected_category_ids.append(value)
        # Caption policy ("random" least-used | "selected" ids). OPTIONAL:
        # when the caller does not provide it the fields are omitted, so the
        # post-time resolution falls back to the saved config (the webapp's
        # manual route and the auto trigger always pass the policy snapshot
        # explicitly). A caption TEXT is never stored: every caption comes
        # from the /captions library (a legacy "caption" param is ignored).
        params_out: dict[str, Any] = {
            "platform": platform,
            "caption": "",  # legacy field, always empty — the caption text
                             # always comes from the library
            "post_mode": mode,
            "category_mode": category_mode,
            "selected_category_ids": selected_category_ids,
        }
        raw_caption_mode = params.get("caption_mode")
        if raw_caption_mode is not None:
            caption_mode = str(raw_caption_mode).strip() or "random"
            if caption_mode not in CAPTION_MODES:
                caption_mode = "random"
            selected_caption_ids: list[str] = []
            for raw in (params.get("selected_caption_ids") or []):
                value = str(raw)
                if value and value not in selected_caption_ids:
                    selected_caption_ids.append(value)
            params_out["caption_mode"] = caption_mode
            params_out["selected_caption_ids"] = selected_caption_ids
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
            "params": params_out,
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
            except _NoVideoAvailable as exc:
                detail = str(exc.message or "") or (
                    "no unposted video available — nothing to post (generate more "
                    "videos, or clear some posted_in marks on /outputs)"
                )
                self._append_logs(execution_id, [
                    f"{ts()}  [worker] {detail}",
                ])
                self._finalize(handle, status="skipped", error=detail)
                return
            except _NoCategorySelected as exc:
                # "selected" categories but none resolves to an existing
                # category — same rule as captions: nothing gets posted.
                self._append_logs(execution_id, [
                    f"{ts()}  [worker] ✗ {exc}",
                ])
                self._finalize(handle, status="failed", error=str(exc))
                return
            except _NoCaptionAvailable as exc:
                # No caption = no post. The user explicitly wants NOTHING
                # published without a caption from the library.
                self._append_logs(execution_id, [
                    f"{ts()}  [worker] ✗ {exc}",
                ])
                self._finalize(handle, status="failed", error=str(exc))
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
        # Every Buffer request made by this client is recorded in the
        # buffer_request_logs collection (quota audit trail).
        client = BufferClient(api_key, on_request=self._log_buffer_request)
        self._append_logs(execution_id, [
            f"{ts()}  [worker] starting post execution",
            f"{ts()}  [worker] target: {params.get('platform') or 'random'}"
            f" · mode: {params.get('post_mode') or 'now'}",
        ])
        self.executions.update_one(
            {"_id": oid, "status": {"$in": ["starting", "running"]}},
            {"$set": {"status": "running", "started_at": utcnow(), "heartbeat_at": utcnow()}},
        )

        # 2. Cached Buffer account info (organizations + channels) — read
        #    from MongoDB, ZERO Buffer API requests. The webapp's "Refresh
        #    from Buffer" button keeps this cache up to date.
        account = self._cached_account()
        channels = [c for c in account["channels"] if c.get("supported")]
        handle.check_alive()

        # 3. Channel choice.
        #    * "random" → the platform with the fewest posted videos so far,
        #      then the least-used channel of that platform;
        #    * a channel id → that exact channel.
        target = str(params.get("platform") or "random")
        if target == "random":
            services = sorted({str(c.get("service") or "").lower() for c in channels})
            if not services:
                raise BufferAPIError(
                    "no supported channel (TikTok / Instagram / Facebook) in the cached "
                    "Buffer account — connect one in Buffer, then click Refresh in the "
                    "Auto Post settings"
                )
            counts = {p: self.slices.count_documents({"posted_platform": p}) for p in services}
            platform = min(services, key=lambda p: (counts[p], random.random()))
            self._append_logs(execution_id, [
                f"{ts()}  [worker] random → least-posted platform: {platform} "
                f"({', '.join(f'{p}={counts[p]}' for p in services)})",
            ])
            platform_channels = [c for c in channels
                                 if str(c.get("service") or "").lower() == platform]
        else:
            channel = next((c for c in channels if str(c.get("id")) == target), None)
            if channel is None:
                raise BufferAPIError(
                    f"the configured channel '{target}' is not in the cached Buffer "
                    "account — click Refresh from Buffer in the Auto Post settings "
                    "(the channel may have been disconnected or the cache is stale)"
                )
            platform = str(channel.get("service") or "").lower()
            platform_channels = [channel]
        channel = min(
            platform_channels,
            key=lambda c: (
                self.slices.count_documents({"buffer_channel_id": c["id"]}),
                random.random(),
            ),
        )
        platform = str(channel.get("service") or "").lower()
        platform_display = PLATFORM_DISPLAY_NAMES.get(platform, platform or "?")
        channel_name = str(channel.get("name") or platform)
        posted_label = f"{platform_display} - {channel_name}"
        self._append_logs(execution_id, [
            f"{ts()}  [worker] channel: {posted_label} (id {channel['id']})",
        ])

        # 4. Caption policy — resolved BEFORE claiming a video so a broken
        #    or empty policy stops the post without touching any video.
        #    There is no default caption and NO manual caption text anymore:
        #    the caption always comes from the /captions library (any legacy
        #    "caption" param text is ignored). No caption → no post.
        caption_mode, caption_ids = self._caption_policy(params, cfg)
        if not self._caption_candidates(caption_mode, caption_ids):
            raise _NoCaptionAvailable(self._no_caption_error(caption_mode))

        # 5. Category policy → which categories the video may come from.
        #    Checked BEFORE claiming a video so a broken policy stops the
        #    post without touching anything:
        #      * random   → the least-posted category that still has an
        #        eligible video (uncategorized outputs count as their own
        #        bucket, so legacy videos stay postable);
        #      * selected → the same least-posted rotation, restricted to
        #        the selection; one selected category = always that one.
        category_mode, category_ids = self._category_policy(params, cfg)
        if category_mode == "selected" and not category_ids:
            raise _NoCategorySelected(
                "no category selected (or the selected categories no longer "
                "exist) — pick categories in the Auto Post settings or switch "
                "back to random"
            )
        bucket = self._pick_category(category_mode, category_ids)
        if bucket is None:
            if category_mode == "selected":
                raise _NoVideoAvailable(
                    "no unposted video available in the selected categories — "
                    "generate more videos or widen the selection"
                )
            raise _NoVideoAvailable()
        self._append_logs(execution_id, [
            f"{ts()}  [worker] category: {bucket['name']} ({bucket['detail']})",
        ])

        # 6. Claim a random unposted, non-bad video from the chosen category
        #    bucket — atomic findOneAndUpdate so concurrent executions can
        #    never take the same video.
        slice_doc = self._claim_next_unposted(
            execution_id, self._category_condition(bucket)
        )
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

        # 7. Caption — the least-used caption from the library (random
        #    across all captions or across the selected ones). Placeholders
        #    are resolved against the claimed video.
        caption_doc = self._pick_caption(caption_mode, caption_ids)
        caption = self._resolve_caption(str(caption_doc.get("text") or ""), slice_doc)
        if not caption.strip():
            raise _NoCaptionAvailable(
                "the picked caption resolved to an empty text — fix it on the /captions page"
            )
        self._append_logs(execution_id, [
            f"{ts()}  [worker] caption: {caption[:160]}",
        ])

        # 8. Upload the video to Buffer by URL, wait until ready. The upload
        #    endpoint long-waits up to 30s server-side, so most videos need
        #    no status poll at all.
        handle.check_alive()
        self._append_logs(execution_id, [
            f"{ts()}  [worker] uploading video to Buffer by URL…",
        ])
        organization_id = str(channel.get("organization_id")
                              or (account["organizations"] or [{}])[0].get("id") or "")
        if not organization_id:
            raise BufferAPIError("cached Buffer account has no organization id — click Refresh")
        asset = client.upload_video_from_url(
            url=video_url, name=f"qvg-{slice_doc['_id']}.mp4", organization_id=organization_id
        )
        asset_id = asset["id"]
        if asset.get("status") != "ready":
            self._append_logs(execution_id, [
                f"{ts()}  [worker] asset {asset_id} processing — waiting for Buffer…",
            ])
            client.wait_asset_ready(
                organization_id=organization_id,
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

        # 9. Create the post — published DIRECTLY on the page (shareNow);
        #    the service drives Buffer's required per-platform metadata
        #    (Instagram rejects posts without metadata.instagram.type).
        post = client.create_post(
            channel_id=channel["id"],
            text=caption,
            video_asset_id=asset_id,
            service=str(channel.get("service") or ""),
            mode=params.get("post_mode") or cfg.get("post_mode") or "now",
            request_name=f"Create post on {posted_label}",
        )
        post_id = str(post.get("id") or "")
        due_at = str(post.get("dueAt") or "")
        self._append_logs(execution_id, [
            f"{ts()}  [worker] ✓ Buffer post created (id {post_id}"
            + (f", due {due_at}" if due_at else "") + ")",
        ])

        # 10. Mark the video as posted ("Platform - Account") and count the
        #    caption usage so the least-used picker keeps rotating.
        now = utcnow()
        self.slices.update_one(
            {"_id": slice_doc["_id"]},
            {"$set": {
                "posted_in": posted_label,
                "posted_platform": platform,
                "buffer_post_id": post_id,
                "buffer_channel_id": channel["id"],
                "buffer_due_at": due_at or None,
                "posted_at": now,
            }, "$unset": {"post_claim": ""}},
        )
        handle.claimed_slice_id = None
        self.captions.update_one(
            {"_id": caption_doc["_id"]},
            {"$inc": {"usage_count": 1}, "$set": {"last_used_at": now}},
        )
        self.executions.update_one(
            {"_id": oid},
            {"$set": {"success_count": 1, "posted_platform": platform,
                      "posted_in": posted_label, "buffer_post_id": post_id}},
        )
        log.info("post %s published: %s on %s", handle.label, post_id, posted_label)

    # --- Buffer helpers ---------------------------------------------------------------

    # --- Buffer account cache / request logging / captions -------------------------

    def _cached_account(self) -> dict[str, Any]:
        """Organizations + channels cached in MongoDB by the webapp Refresh.

        Returns a dict with ``organizations`` (list of {id, name}) and
        ``channels`` (list of channel docs carrying organization_id and a
        ``supported`` flag). This NEVER hits the Buffer API — the whole point
        is to spend zero quota on account info per post.
        """
        doc = self.buffer_account.find_one({"_id": "global"}) or {}
        channels = [c for c in (doc.get("channels") or []) if isinstance(c, dict) and c.get("id")]
        orgs = [o for o in (doc.get("organizations") or []) if isinstance(o, dict) and o.get("id")]
        if not channels:
            raise BufferAPIError(
                "no Buffer account info cached yet — open the Auto Post settings and click "
                '"Refresh from Buffer" once (this is done on purpose: account info is '
                "fetched once and cached, so posts spend no quota on it)"
            )
        return {"organizations": orgs, "channels": channels}

    def _log_buffer_request(self, name: str, ok: bool, detail: str = "") -> None:
        """Record one Buffer API request in the buffer_request_logs collection.

        Wired into BufferClient(on_request=...) — the callback must never
        raise, and a logging failure must never break a post.
        """
        try:
            self.request_logs.insert_one({
                "name": str(name or "Buffer request")[:200],
                "status": "success" if ok else "failed",
                "detail": str(detail or "")[:500],
                "created_at": utcnow(),
            })
        except Exception:  # noqa: BLE001
            log.exception("failed to record a Buffer request log")

    # --- Caption library ----------------------------------------------------------------

    def _caption_policy(
        self, params: dict[str, Any], cfg: dict[str, Any]
    ) -> tuple[str, list[ObjectId]]:
        """Resolve the caption policy for one post.

        Returns ``(mode, ids)``:

        * ``("random", [])``    — the least-used caption across the whole
          library;
        * ``("selected", ids)`` — the same least-used rule restricted to
          the given captions (one id = always that caption).

        Params (written by the webapp / manual "Post now" popup) win over the
        saved config; legacy executions without caption fields fall back to
        the config doc. Invalid / duplicate ids are dropped. A caption TEXT
        is never part of the policy — captions only come from the library.
        """
        mode = str(params.get("caption_mode") or cfg.get("caption_mode") or "random")
        if mode not in CAPTION_MODES:
            mode = "random"
        if mode != "selected":
            return "random", []
        raw = params.get("selected_caption_ids")
        if raw is None:
            raw = cfg.get("selected_caption_ids")
        ids: list[ObjectId] = []
        seen: set[str] = set()
        for item in (raw or []):
            try:
                oid = ObjectId(str(item))
            except Exception:
                continue
            if str(oid) not in seen:
                seen.add(str(oid))
                ids.append(oid)
        return "selected", ids

    def _caption_filter(self, mode: str, ids: list[ObjectId]) -> dict[str, Any]:
        """Mongo filter for the captions a post may draw from.

        * caption_mode "random"   → every caption in the library;
        * caption_mode "selected" → only the selected captions (unknown
          ids simply match nothing).
        """
        if mode == "selected":
            return {"_id": {"$in": ids}}
        return {}

    def _caption_candidates(
        self, mode: str, ids: list[ObjectId]
    ) -> list[dict[str, Any]]:
        """The captions available for the next post (per the policy)."""
        try:
            return list(self.captions.find(self._caption_filter(mode, ids)))
        except Exception:
            return []

    @staticmethod
    def _no_caption_error(mode: str) -> str:
        if mode == "selected":
            return (
                "no caption selected (or the selected captions no longer exist) — "
                "pick captions on the /captions page, in the Auto Post settings or "
                "in the manual post popup, or switch back to random"
            )
        return (
            "the caption library is empty — create captions on the /captions page "
            "before posting (no caption = no post, by design)"
        )

    def _pick_caption(
        self, mode: str, ids: list[ObjectId]
    ) -> dict[str, Any]:
        """Pick the caption with the fewest usages (ties broken randomly)."""
        candidates = self._caption_candidates(mode, ids)
        if not candidates:
            raise _NoCaptionAvailable(self._no_caption_error(mode))
        return min(
            candidates,
            key=lambda c: (int(c.get("usage_count") or 0), random.random()),
        )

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

    # --- Category policy ---------------------------------------------------------

    def _category_policy(
        self, params: dict[str, Any], cfg: dict[str, Any]
    ) -> tuple[str, list[ObjectId]]:
        """Resolve the category policy for one post.

        Returns ``(mode, ids)``:

        * ``("random", [])``  — the least-posted category rotation over every
          category (plus the uncategorized bucket);
        * ``("selected", ids)`` — the same rotation restricted to the given
          categories. Params (written by the webapp / manual popup) win over
          the saved config; legacy executions without category fields fall
          back to the config doc. Invalid / duplicate ids are dropped.
        """
        mode = str(params.get("category_mode") or cfg.get("category_mode") or "random")
        if mode not in CATEGORY_MODES:
            mode = "random"
        if mode != "selected":
            return "random", []
        raw = params.get("selected_category_ids")
        if raw is None:
            raw = cfg.get("selected_category_ids")
        ids: list[ObjectId] = []
        seen: set[str] = set()
        for item in (raw or []):
            try:
                oid = ObjectId(str(item))
            except Exception:
                continue
            if str(oid) not in seen:
                seen.add(str(oid))
                ids.append(oid)
        # Keep only the categories that still exist (deleted ones drop out
        # of the rotation gracefully; an all-deleted selection surfaces as
        # _NoCategorySelected below — same rule as the caption policy).
        if ids:
            existing = {
                str(doc["_id"])
                for doc in self.categories.find({"_id": {"$in": ids}}, {"_id": 1})
            }
            ids = [i for i in ids if str(i) in existing]
        return "selected", ids

    def _bucket_counts(self) -> tuple[dict[str, int], dict[str, int]]:
        """Per-category-bucket counts used by the rotation.

        Returns ``(available, posted)`` where each map is keyed by the
        category id (as ``str``; ``""`` = the uncategorized bucket) and:

        * ``available[b]`` — how many eligible (unposted, non-bad, unclaimed)
          videos bucket ``b`` still holds;
        * ``posted[b]``    — how many videos from bucket ``b`` were already
          published (the "usage" the rotation minimizes — computed from the
          slices themselves, so it never touches the production
          ``usage_count`` of the categories).
        """
        available: dict[str, int] = {}
        for doc in self.slices.find(
            self._candidate_filter(), {"selected_category_id": 1}
        ):
            key = str(doc.get("selected_category_id") or "")
            available[key] = available.get(key, 0) + 1
        posted: dict[str, int] = {}
        for doc in self.slices.find(
            {"posted_in": {"$nin": [None, ""]}}, {"selected_category_id": 1}
        ):
            key = str(doc.get("selected_category_id") or "")
            posted[key] = posted.get(key, 0) + 1
        return available, posted

    def _pick_category(
        self, mode: str, ids: list[ObjectId]
    ) -> dict[str, Any] | None:
        """Choose the bucket the next video comes from.

        The bucket with the FEWEST posted videos wins (ties broken
        randomly) among the buckets that still hold at least one eligible
        video — so content spreads evenly across categories and an
        exhausted category never blocks a post. Returns ``None`` when no
        bucket has an eligible video.
        """
        available, posted = self._bucket_counts()
        if mode == "selected":
            available = {str(i): available.get(str(i), 0) for i in ids}
        keys = [k for k, n in available.items() if n > 0]
        if not keys:
            return None
        chosen = min(keys, key=lambda k: (posted.get(k, 0), random.random()))

        name = "uncategorized"
        if chosen:
            cat = self.categories.find_one({"_id": ObjectId(chosen)})
            if cat is None:
                name = f"(deleted category {chosen})"
            else:
                name = str(cat.get("name") or chosen)
        # Rotation summary: every competing bucket and its posted count,
        # least-posted first (capped so the line stays readable).
        ordered = sorted(keys, key=lambda k: (posted.get(k, 0), k))[:6]
        detail = " · ".join(
            f"{self._bucket_label(k)}={posted.get(k, 0)}" for k in ordered
        )
        if len(keys) > len(ordered):
            detail += f" · +{len(keys) - len(ordered)} more"
        if mode == "selected":
            n = len(ids)
            detail = (
                f"always this one · {detail}"
                if n == 1
                else f"least-posted of the {n} selected categories · {detail}"
            )
        else:
            detail = f"least-posted rotation · {detail}"
        return {"key": chosen, "name": name, "detail": detail}

    def _bucket_label(self, key: str) -> str:
        """Short bucket label for the rotation log line."""
        if not key:
            return "uncategorized"
        cat = self.categories.find_one({"_id": ObjectId(key)})
        return str((cat or {}).get("name") or key[:8])

    def _category_condition(self, bucket: dict[str, Any]) -> dict[str, Any] | None:
        """Mongo condition restricting the video claim to one bucket.

        ``bucket["key"]`` is the category id (``""`` = uncategorized). The
        condition matches both the ObjectId and its string form so slices
        written by older code paths still resolve.
        """
        if not bucket.get("key"):
            return {
                "$or": [
                    {"selected_category_id": None},
                    {"selected_category_id": {"$exists": False}},
                    {"selected_category_id": ""},
                ]
            }
        oid = ObjectId(bucket["key"])
        return {"selected_category_id": {"$in": [oid, str(oid)]}}

    # --- Video claiming ---------------------------------------------------------------

    def _candidate_filter(self, category_cond: dict[str, Any] | None = None) -> dict[str, Any]:
        """Videos eligible for posting: successful output, not bad, never
        posted (posted_in empty), and not claimed by another running post.
        ``category_cond`` optionally restricts the pool to one category
        bucket (see ``_category_condition``)."""
        base: dict[str, Any] = {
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
        if category_cond:
            cond = dict(category_cond)
            cat_or = cond.pop("$or", None)
            if cat_or is not None:
                base["$and"] = [{"$or": cat_or}]
            base.update(cond)
        return base

    def _claim_next_unposted(
        self, execution_id: str, category_cond: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """Claim one random eligible video — race-safe via findOneAndUpdate.

        Draws a handful of random candidates (Mongo ``$sample``) — restricted
        to ``category_cond``'s bucket when a category policy is active — then
        atomically claims the first one that still matches the eligibility
        filter. Two concurrent executions can therefore never claim the
        same video: the loser's update simply matches nothing.
        """
        base = self._candidate_filter(category_cond)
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
