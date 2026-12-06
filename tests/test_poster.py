"""Tests for the Buffer auto-post lane (worker/poster.py + buffer_client.py).

Runs fully offline against mongomock. BufferClient is replaced by a fake
that records calls, so the whole queue → claim → caption pick → upload →
createPost → mark-posted lifecycle is exercised without any network access.

The quota contract is tested explicitly: a post must NEVER call the
organizations / channels queries (account info comes from the
``buffer_account`` cache written by the webapp "Refresh from Buffer"
button), every Buffer request is recorded in ``buffer_request_logs``, and a
post without an available caption stops without posting anything.
"""

from __future__ import annotations

import sys
import time
from datetime import timedelta
from pathlib import Path

import mongomock
import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from worker import poster as poster_mod  # noqa: E402
from worker.buffer_client import (  # noqa: E402
    BufferAPIError,
    BufferClient,
    _extract_asset_id,
)
from worker.poster import (  # noqa: E402
    AutoPostWorker,
    DEFAULT_CONFIG,
    _NoVideoAvailable,
    utcnow,
)


# --- Fixtures -----------------------------------------------------------------


class FakeBufferClient:
    """Stands in for BufferClient; records every call."""

    instances: list["FakeBufferClient"] = []

    def __init__(self, api_key: str, *, timeout: float = 30.0, on_request=None) -> None:
        assert api_key, "worker must always pass a key"
        self.api_key = api_key
        self.on_request = on_request
        self.calls: list[tuple[str, dict]] = []
        self.asset = {"id": "asset-123", "status": "ready"}
        self.post = {"id": "buf-post-1", "dueAt": "2026-12-06T00:00:00.000Z"}
        self.create_calls: list[dict] = []
        FakeBufferClient.instances.append(self)

    # Account-info queries — the poster must NEVER call these (quota!). They
    # exist because the real client exposes them (used by the webapp refresh).
    def get_organizations(self):
        self.calls.append(("orgs", {}))
        return [{"id": "org1", "name": "Test Org"}]

    def get_channels(self, organization_id):
        self.calls.append(("channels", {"org": organization_id}))
        return [
            {"id": "ch-tt", "name": "Coran TikTok", "service": "tiktok", "type": "channel"},
            {"id": "ch-ig", "name": "Coran IG", "service": "instagram", "type": "channel"},
        ]

    def upload_video_from_url(self, *, url, name, organization_id):
        self.calls.append(("upload", {"url": url, "name": name, "org": organization_id}))
        self._report("Upload video to Buffer", True, "")
        return dict(self.asset)

    def wait_asset_ready(self, **_kw):
        self.calls.append(("wait", {}))
        self._report("Check video processing status", True, "")
        return dict(self.asset)

    def _report(self, name, ok, detail):
        # same contract as the real client — never raises
        if self.on_request is not None:
            try:
                self.on_request(name, ok, detail)
            except Exception:
                pass

    def create_post(self, *, channel_id, text, video_asset_id, service="",
                    mode="now", due_at=None, request_name="Create Buffer post"):
        self.create_calls.append({
            "channel_id": channel_id,
            "text": text,
            "asset": video_asset_id,
            "service": service,
            "mode": mode,
            "request_name": request_name,
        })
        self.calls.append(("create", {"channel": channel_id, "name": request_name}))
        self._report(request_name, True, "")
        return dict(self.post)


@pytest.fixture()
def db():
    return mongomock.MongoClient().get_database("qvg_test")


@pytest.fixture()
def worker(db, monkeypatch):
    FakeBufferClient.instances.clear()
    monkeypatch.setattr(poster_mod, "BufferClient", FakeBufferClient)
    w = AutoPostWorker(db, max_post_seconds=60)
    return w


def seed_account_cache(db, *, with_tiktok=True, with_instagram=True, with_fb=False):
    """The cached Buffer account written by the webapp Refresh button."""
    channels = []
    if with_tiktok:
        channels.append({"id": "ch-tt", "name": "Coran TikTok", "service": "tiktok",
                         "type": "channel", "supported": True, "organization_id": "org1"})
    if with_instagram:
        channels.append({"id": "ch-ig", "name": "Coran IG", "service": "instagram",
                         "type": "channel", "supported": True, "organization_id": "org1"})
    if with_fb:
        channels.append({"id": "ch-fb", "name": "Coran FB", "service": "facebook",
                         "type": "channel", "supported": True, "organization_id": "org1"})
    db["buffer_account"].update_one(
        {"_id": "global"},
        {"$set": {
            "organizations": [{"id": "org1", "name": "Test Org"}],
            "channels": channels,
            "fetched_at": utcnow(),
        }},
        upsert=True,
    )
    return channels


def make_caption(db, name, text="Salam caption", usage=0):
    return db["captions"].insert_one({
        "name": name,
        "text": text,
        "usage_count": usage,
        "last_used_at": None,
        "created_at": utcnow(),
        "updated_at": utcnow(),
    }).inserted_id


def make_category(db, name):
    return db["categories"].insert_one({
        "name": name,
        "usage_count": 0,
        "last_used_at": None,
        "created_at": utcnow(),
    }).inserted_id


def make_slice(db, *, posted_in=None, posted_platform=None, bad=False,
               url="https://vid.mp4", name="Sourate 1", category_id=None):
    oid = mongomock.ObjectId()
    db["audios"].insert_one({"_id": oid, "name": name})
    doc = {
        "_id": oid,
        "status": "success",
        "output": {"cloudinary_url": url, "duration_seconds": 60, "width": 1080, "height": 1920},
        "audio_id": str(oid),
        "bad_result": bad,
        "created_at": utcnow(),
    }
    if category_id is not None:
        doc["selected_category_id"] = (
            category_id if isinstance(category_id, mongomock.ObjectId)
            else mongomock.ObjectId(str(category_id))
        )
    if posted_in is not None:
        doc["posted_in"] = posted_in
    if posted_platform is not None:
        doc["posted_platform"] = posted_platform
    db["execution_slices"].insert_one(doc)
    return oid


def queue_post(worker, *, platform="random", post_mode="now",
               category_mode=None, selected_category_ids=None,
               caption_mode=None, selected_caption_ids=None):
    params: dict = {"platform": platform, "post_mode": post_mode}
    if category_mode is not None:
        params["category_mode"] = category_mode
    if selected_category_ids is not None:
        params["selected_category_ids"] = selected_category_ids
    if caption_mode is not None:
        params["caption_mode"] = caption_mode
    if selected_caption_ids is not None:
        params["selected_caption_ids"] = selected_caption_ids
    return worker._queue_execution(
        trigger="manual",
        params=params,
    )


def wait_final(db, execution_id, timeout=5.0):
    from bson import ObjectId

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        doc = db["executions"].find_one({"_id": ObjectId(execution_id)})
        if doc and doc.get("status") in ("success", "failed", "canceled", "skipped"):
            return doc
        time.sleep(0.02)
    raise AssertionError("execution did not finalize in time")


def configure(db, **overrides):
    cfg = {k: v for k, v in DEFAULT_CONFIG.items() if k != "_id"}
    cfg["buffer_api_key"] = "test-key"
    cfg["caption_mode"] = overrides.pop("caption_mode", "random")
    cfg["selected_caption_ids"] = overrides.pop("selected_caption_ids", [])
    cfg["category_mode"] = overrides.pop("category_mode", "random")
    cfg["selected_category_ids"] = overrides.pop("selected_category_ids", [])
    cfg.update(overrides)
    db["autopost_config"].update_one({"_id": "global"}, {"$set": cfg}, upsert=True)


# --- Config loading -----------------------------------------------------------


def test_default_config_created(worker, db):
    cfg = worker._load_config()
    assert cfg["enabled"] is False
    assert cfg["interval_minutes"] == 60
    assert cfg["max_concurrent_posts"] == 1
    assert cfg["platform_target"] == "random"
    assert cfg["post_mode"] == "now"
    assert cfg["caption_mode"] == "random"
    assert cfg["selected_caption_ids"] == []
    assert db["autopost_config"].find_one({"_id": "global"}) is not None


def test_legacy_platform_name_normalized_to_random(worker, db):
    """A platform_target saved by the old UI ("tiktok") is no longer a
    channel id — it must normalize to "random" so auto-post keeps working
    after the upgrade instead of failing every run."""
    db["autopost_config"].insert_one({
        "_id": "global", "enabled": True, "interval_minutes": 5,
        "max_concurrent_posts": 1, "platform_target": "tiktok",
        "post_mode": "now", "caption_mode": "random",
        "selected_caption_ids": [], "buffer_api_key": "k",
    })
    cfg = worker._load_config()
    assert cfg["platform_target"] == "random"
    assert db["autopost_config"].find_one({"_id": "global"})["platform_target"] == "random"


def test_config_invalid_enums_sanitized(worker, db):
    db["autopost_config"].insert_one({
        "_id": "global", "enabled": True, "interval_minutes": 5,
        "max_concurrent_posts": 2, "platform_target": "myspace",
        "post_mode": "teleport", "caption_mode": "magic",
        "selected_caption_ids": "not-a-list", "buffer_api_key": "k",
    })
    cfg = worker._load_config()
    assert cfg["platform_target"] == "myspace"  # channel ids pass through
    assert cfg["post_mode"] == "now"
    assert cfg["caption_mode"] == "random"
    assert cfg["selected_caption_ids"] == []


# --- Video claiming (atomic findOneAndUpdate) ----------------------------------


def test_claim_excludes_posted_bad_and_claimed(worker, db):
    fresh = make_slice(db)
    make_slice(db, posted_in="TikTok - Coran TikTok")
    make_slice(db, bad=True)
    claimed = make_slice(db)
    db["execution_slices"].update_one(
        {"_id": claimed}, {"$set": {"post_claim": {"execution_id": "other", "claimed_at": utcnow()}}}
    )
    doc = worker._claim_next_unposted("exec-1")
    assert doc["_id"] == fresh
    # claimed atomically:
    again = db["execution_slices"].find_one({"_id": fresh})
    assert again["post_claim"]["execution_id"] == "exec-1"


def test_claim_never_returns_same_video_twice(worker, db):
    a = make_slice(db)
    b = make_slice(db)
    first = worker._claim_next_unposted("exec-1")
    second = worker._claim_next_unposted("exec-2")
    assert {first["_id"], second["_id"]} == {a, b}


def test_claim_raises_when_nothing_available(worker, db):
    make_slice(db, posted_in="Someone")
    make_slice(db, bad=True)
    with pytest.raises(_NoVideoAvailable):
        worker._claim_next_unposted("exec-1")


def test_claim_atomicity_under_pre_claimed_candidates(worker, db):
    """Simulate another worker claiming a candidate between $sample and
    findOneAndUpdate: the claim must skip it and take the next one."""
    a, b = make_slice(db), make_slice(db)
    db["execution_slices"].update_one(
        {"_id": a}, {"$set": {"post_claim": {"execution_id": "rival", "claimed_at": utcnow()}}}
    )
    doc = worker._claim_next_unposted("exec-1")
    assert doc["_id"] == b


# --- Caption resolution ---------------------------------------------------------


def test_resolve_caption_placeholders(worker, db):
    audio_id = mongomock.ObjectId()
    db["audios"].insert_one({"_id": audio_id, "name": "Al-Mulk"})
    slice_doc = {
        "audio_id": str(audio_id),
        "output": {"cloudinary_url": "https://res.cloudinary.com/v.mp4"},
    }
    out = worker._resolve_caption("Listen to {{audio_name}} → {{video_url}}", slice_doc)
    assert out == "Listen to Al-Mulk → https://res.cloudinary.com/v.mp4"


def test_resolve_caption_plain(worker, db):
    assert worker._resolve_caption("Just a caption", {}) == "Just a caption"


# --- Full post lifecycle ----------------------------------------------------------


def test_post_success_marks_video_posted(worker, db):
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1", "Ya Allah {{audio_name}}")
    slice_id = make_slice(db, name="Al-Kahf")
    doc = queue_post(worker, platform="ch-tt")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    slice_doc = db["execution_slices"].find_one({"_id": slice_id})
    # "Platform - Account" label, not the bare account name.
    assert slice_doc["posted_in"] == "TikTok - Coran TikTok"
    assert slice_doc["posted_platform"] == "tiktok"
    assert slice_doc["buffer_post_id"] == "buf-post-1"
    assert "post_claim" not in slice_doc
    assert final["success_count"] == 1
    assert final["posted_in"] == "TikTok - Coran TikTok"
    client = FakeBufferClient.instances[-1]
    assert client.create_calls[0]["channel_id"] == "ch-tt"
    # the caption comes from the library, placeholders resolved against
    # the claimed video's audio name
    assert client.create_calls[0]["text"] == "Ya Allah Al-Kahf"
    assert client.create_calls[0]["mode"] == "now"
    assert client.create_calls[0]["service"] == "tiktok"
    # request name carries the "Platform - Account" label
    assert client.create_calls[0]["request_name"] == "Create post on TikTok - Coran TikTok"


def test_post_never_calls_account_info_queries(worker, db):
    """THE quota contract: a post spends its requests on upload + createPost
    only — never on organizations / channels (those come from the DB cache)."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)
    doc = queue_post(worker, platform="random")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    client = FakeBufferClient.instances[-1]
    kinds = [k for k, _ in client.calls]
    assert "orgs" not in kinds
    assert "channels" not in kinds
    assert kinds.count("upload") == 1
    assert kinds.count("create") == 1


def test_post_random_picks_least_posted_platform(worker, db):
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    # Instagram already has 2 posted videos, TikTok has 1 → random must pick TikTok.
    for i in range(2):
        make_slice(db, posted_in="Instagram - Coran IG", posted_platform="instagram")
    make_slice(db, posted_in="TikTok - Coran TikTok", posted_platform="tiktok")
    fresh = make_slice(db)
    doc = queue_post(worker, platform="random")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    assert final["posted_platform"] == "tiktok"
    slice_doc = db["execution_slices"].find_one({"_id": fresh})
    assert slice_doc["posted_platform"] == "tiktok"
    assert slice_doc["posted_in"] == "TikTok - Coran TikTok"


def test_post_to_specific_channel_id(worker, db):
    configure(db)
    seed_account_cache(db)  # least-posted would be tiktok, but we force instagram
    make_caption(db, "c1")
    for i in range(3):
        make_slice(db, posted_in="TikTok - Coran TikTok", posted_platform="tiktok")
    make_slice(db)
    doc = queue_post(worker, platform="ch-ig")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    assert final["posted_in"] == "Instagram - Coran IG"
    client = FakeBufferClient.instances[-1]
    assert client.create_calls[0]["channel_id"] == "ch-ig"
    assert client.create_calls[0]["service"] == "instagram"


def test_post_fails_when_channel_not_cached(worker, db):
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)
    doc = queue_post(worker, platform="ch-ghost")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "not in the cached Buffer account" in (final.get("error_message") or "")
    # claim released
    assert db["execution_slices"].find_one({"post_claim": {"$exists": True}}) is None


def test_post_fails_without_cached_account(worker, db):
    configure(db)  # no buffer_account doc at all
    make_caption(db, "c1")
    make_slice(db)
    doc = queue_post(worker)
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "Refresh from Buffer" in (final.get("error_message") or "")
    # and it spent ZERO requests finding that out
    client = FakeBufferClient.instances[-1]
    assert client.calls == []


def test_post_skipped_when_no_videos(worker, db):
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    doc = queue_post(worker)
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "skipped"
    assert "no unposted video" in (final.get("error_message") or "")


def test_post_failed_without_api_key(worker, db, monkeypatch):
    monkeypatch.delenv("BUFFER_API_KEY", raising=False)
    configure(db, buffer_api_key="")
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)
    doc = queue_post(worker)
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "no Buffer API key" in (final.get("error_message") or "")


def test_api_key_falls_back_to_env(worker, db, monkeypatch):
    monkeypatch.setenv("BUFFER_API_KEY", "env-key")
    configure(db, buffer_api_key="")
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)
    doc = queue_post(worker)
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    assert FakeBufferClient.instances[-1].api_key == "env-key"


def test_failure_releases_claim(worker, db, monkeypatch):
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)

    class BoomClient(FakeBufferClient):
        def upload_video_from_url(self, **kw):
            raise BufferAPIError("upload exploded")

    monkeypatch.setattr(poster_mod, "BufferClient", BoomClient)
    doc = queue_post(worker, platform="ch-tt")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "upload exploded" in (final.get("error_message") or "")
    # The claimed video is released so a later run can retry it.
    assert db["execution_slices"].find_one({"post_claim": {"$exists": True}}) is None


def test_max_concurrent_posts_respected(worker, db):
    configure(db, max_concurrent_posts=1)
    seed_account_cache(db)
    make_caption(db, "c1")
    for i in range(3):
        make_slice(db)
    d1, d2 = queue_post(worker), queue_post(worker)
    worker.tick()
    # Only ONE post may execute — the second stays queued until the next tick.
    assert db["executions"].count_documents({"kind": "post", "status": "queued"}) >= 1
    wait_final(db, str(d1["_id"]))
    # The next tick starts the queued one (mirrors the 5s worker poll loop).
    worker.tick()
    wait_final(db, str(d2["_id"]))
    # A further tick reaps the finished handle (production reaps every poll).
    worker.tick()
    assert len(worker._handles) == 0


def test_scheduler_lane_does_not_touch_post_runs(db):
    """The production scheduler must never start a kind=post execution."""
    from worker.scheduler import SchedulerWorker

    sched = SchedulerWorker(db, max_run_seconds=60)
    oid = mongomock.ObjectId()
    db["executions"].insert_one({
        "_id": oid, "kind": "post", "status": "queued", "trigger": "manual",
        "params": {"platform": "random", "caption": "", "post_mode": "now"},
        "created_at": utcnow(), "run_label": "post-x",
        "success_count": 0, "failed_count": 0, "total_slices": 0,
        "cancel_requested": False, "started_at": None, "completed_at": None,
        "pid": None, "heartbeat_at": None, "github_run_id": "post-x",
    })
    sched._start_queued(5)
    doc = db["executions"].find_one({"_id": oid})
    assert doc["status"] == "queued"  # untouched
    assert len(sched._handles) == 0


# --- Caption policy -------------------------------------------------------------


def test_caption_random_picks_least_used_and_counts_usage(worker, db):
    configure(db)
    seed_account_cache(db)
    least = make_caption(db, "least", "text least", usage=1)
    make_caption(db, "most", "text most", usage=7)
    make_slice(db)
    doc = queue_post(worker, platform="ch-tt")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    client = FakeBufferClient.instances[-1]
    assert client.create_calls[0]["text"] == "text least"
    # usage incremented after the successful post
    assert db["captions"].find_one({"_id": least})["usage_count"] == 2
    assert db["captions"].find_one({"_id": least})["last_used_at"] is not None


def test_caption_selected_mode_restricts_the_pool(worker, db):
    caption_a = make_caption(db, "a", "text A", usage=0)
    caption_b = make_caption(db, "b", "text B", usage=5)
    caption_c = make_caption(db, "c", "text C", usage=0)  # NOT selected
    configure(db, caption_mode="selected", selected_caption_ids=[str(caption_a), str(caption_b)])
    seed_account_cache(db)
    make_slice(db)
    doc = queue_post(worker, platform="ch-tt")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    client = FakeBufferClient.instances[-1]
    # least-used among the SELECTED captions only → "a"
    assert client.create_calls[0]["text"] == "text A"


def test_no_captions_stops_posting(worker, db):
    """No caption in the library → the post FAILS, nothing is published, no
    video is claimed, no Buffer request is spent."""
    configure(db)
    seed_account_cache(db)
    make_slice(db)
    doc = queue_post(worker, platform="random")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "caption" in (final.get("error_message") or "")
    # nothing claimed, nothing uploaded
    assert db["execution_slices"].find_one({"post_claim": {"$exists": True}}) is None
    client = FakeBufferClient.instances[-1]
    assert client.calls == []


def test_no_captions_in_selected_mode_stops_posting(worker, db):
    caption_a = make_caption(db, "a", "text A", usage=0)
    configure(db, caption_mode="selected", selected_caption_ids=[str(caption_a)])
    db["captions"].delete_many({})  # the selected caption vanished (deleted)
    seed_account_cache(db)
    make_slice(db)
    doc = queue_post(worker, platform="random")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "caption" in (final.get("error_message") or "")


def test_manual_caption_policy_overrides_the_config(worker, db):
    """A manual run with its own caption selection wins over the saved
    config: only the captions selected in the popup are eligible."""
    caption_a = make_caption(db, "a", "from config A", usage=0)
    caption_b = make_caption(db, "b", "picked in the popup B", usage=0)
    # config points at A, the manual run picks B instead
    configure(db, caption_mode="selected", selected_caption_ids=[str(caption_a)])
    seed_account_cache(db)
    make_slice(db)
    doc = queue_post(
        worker,
        platform="ch-tt",
        caption_mode="selected",
        selected_caption_ids=[str(caption_b)],
    )
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    client = FakeBufferClient.instances[-1]
    assert client.create_calls[0]["text"] == "picked in the popup B"
    # only the caption actually used is counted
    assert db["captions"].find_one({"_id": caption_b})["usage_count"] == 1
    assert db["captions"].find_one({"_id": caption_a})["usage_count"] == 0


def test_legacy_manual_caption_text_is_ignored(worker, db):
    """A legacy queued doc carrying a manual caption TEXT must NOT bypass
    the library: with an empty library the post fails (no caption = no
    post), no video is claimed, no Buffer request is spent."""
    configure(db)
    seed_account_cache(db)
    make_slice(db)  # NOTE: no captions in the library at all
    doc = worker._queue_execution(
        trigger="manual",
        params={
            "platform": "ch-tt",
            "caption": "custom caption typed by hand {{audio_name}}",
            "post_mode": "now",
        },
    )
    # the legacy text is stripped from the queued doc's params
    assert doc["params"]["caption"] == ""
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "caption" in (final.get("error_message") or "")
    # nothing claimed, nothing uploaded
    assert db["execution_slices"].find_one({"post_claim": {"$exists": True}}) is None
    client = FakeBufferClient.instances[-1]
    assert client.calls == []


# --- Category policy (random least-posted / selected) ---------------------------


def test_category_random_picks_least_posted_bucket(worker, db):
    """Random category = the bucket with the FEWEST posted videos that still
    has an eligible video — so posts spread evenly across categories."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    cat_a = make_category(db, "Coran")
    cat_b = make_category(db, "Histoire")
    # Coran already has 2 posted videos, Histoire has 0 → the post must
    # claim a video from Histoire.
    for _ in range(2):
        make_slice(db, posted_in="TikTok - Coran TikTok", posted_platform="tiktok",
                   category_id=cat_a)
    slice_b = make_slice(db, category_id=cat_b)
    doc = queue_post(worker, platform="ch-tt")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    claimed = db["execution_slices"].find_one({"_id": slice_b})
    assert claimed["posted_in"] == "TikTok - Coran TikTok"
    # the log line explains the rotation
    lines = "\n".join(db["execution_logs"].find_one({"_id": doc["_id"]})["lines"])
    assert "category: Histoire" in lines


def test_category_selected_mode_restricts_the_pool(worker, db):
    """Selected categories: the video must come from one of them — when the
    selection holds nothing eligible the post skips with a clear message."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    cat_a = make_category(db, "Coran")
    cat_b = make_category(db, "Histoire")
    make_slice(db, category_id=cat_a)  # only Coran has an eligible video
    doc = queue_post(worker, platform="random",
                     category_mode="selected", selected_category_ids=[str(cat_b)])
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "skipped"
    assert "selected categories" in (final.get("error_message") or "")
    client = FakeBufferClient.instances[-1]
    assert client.calls == []  # nothing was ever uploaded


def test_category_selected_multiple_rotates_least_posted(worker, db):
    """Several selected categories: same least-posted rotation, restricted
    to the selection (mirrors the selected-captions rule)."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    cat_a = make_category(db, "Coran")
    cat_b = make_category(db, "Histoire")
    # Coran posted twice, Histoire once → rotation picks Histoire.
    make_slice(db, posted_in="TikTok - Coran TikTok", posted_platform="tiktok",
               category_id=cat_a)
    make_slice(db, posted_in="TikTok - Coran TikTok", posted_platform="tiktok",
               category_id=cat_a)
    make_slice(db, posted_in="TikTok - Coran TikTok", posted_platform="tiktok",
               category_id=cat_b)
    slice_a = make_slice(db, category_id=cat_a)
    slice_b = make_slice(db, category_id=cat_b)
    doc = queue_post(worker, platform="random",
                     category_mode="selected",
                     selected_category_ids=[str(cat_a), str(cat_b)])
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    # the video came from Histoire (least-posted of the selection)
    assert db["execution_slices"].find_one({"_id": slice_b})["posted_in"]
    assert "posted_in" not in (db["execution_slices"].find_one({"_id": slice_a}) or {})


def test_category_single_selection_is_always_that_one(worker, db):
    """One selected category = every post comes from it, even when other
    buckets are far less posted."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    cat_a = make_category(db, "Coran")
    cat_b = make_category(db, "Histoire")
    make_slice(db, category_id=cat_b)  # never posted, would win a rotation
    slice_a = make_slice(db, category_id=cat_a)
    doc = queue_post(worker, platform="random",
                     category_mode="selected", selected_category_ids=[str(cat_a)])
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    assert db["execution_slices"].find_one({"_id": slice_a})["posted_in"]


def test_category_uncategorized_bucket_participates_in_random(worker, db):
    """Legacy videos without a category form their own bucket in random mode
    (and can even win the rotation), so they stay postable."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    cat_a = make_category(db, "Coran")
    # every categorized video is already posted; the uncategorized one is not
    make_slice(db, posted_in="TikTok - Coran TikTok", posted_platform="tiktok",
               category_id=cat_a)
    fresh = make_slice(db)  # no selected_category_id at all
    doc = queue_post(worker, platform="random")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    assert db["execution_slices"].find_one({"_id": fresh})["posted_in"]
    lines = "\n".join(db["execution_logs"].find_one({"_id": doc["_id"]})["lines"])
    assert "category: uncategorized" in lines


def test_no_category_selected_stops_posting(worker, db):
    """Selected mode with an empty selection stops the post — same rule as
    captions: nothing gets published."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)
    doc = queue_post(worker, platform="random",
                     category_mode="selected", selected_category_ids=[])
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "no category selected" in (final.get("error_message") or "")
    client = FakeBufferClient.instances[-1]
    assert client.calls == []


def test_deleted_selected_categories_stop_posting(worker, db):
    """A selection whose categories were all deleted resolves to nothing —
    the post fails with the same clear error."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)
    doc = queue_post(worker, platform="random",
                     category_mode="selected",
                     selected_category_ids=["507f1f77bcf86cd799439011"])
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "no category selected" in (final.get("error_message") or "")


def test_manual_category_params_win_over_config(worker, db):
    """The run params (written by the manual popup) override the config
    policy; legacy params without category fields fall back to the config."""
    cat = make_category(db, "Coran")
    cfg = {"category_mode": "selected", "selected_category_ids": [str(cat)]}
    assert worker._category_policy(
        {"category_mode": "random", "selected_category_ids": []}, cfg
    ) == ("random", [])
    assert worker._category_policy({}, cfg) == ("selected", [mongomock.ObjectId(str(cat))])
    assert worker._category_policy({}, {"category_mode": "random"}) == ("random", [])


def test_auto_post_snapshots_category_policy(worker, db):
    """Auto-scheduled posts snapshot the config category policy into their
    params, so every execution is self-describing."""
    cat = make_category(db, "Coran")
    configure(db, enabled=True, interval_minutes=30,
              category_mode="selected", selected_category_ids=[str(cat)],
              next_post_at=utcnow() - timedelta(minutes=1))
    worker.tick()
    doc = db["executions"].find_one({"kind": "post", "trigger": "auto"})
    assert doc is not None
    assert doc["params"]["category_mode"] == "selected"
    assert doc["params"]["selected_category_ids"] == [str(cat)]


def test_queue_execution_snapshots_and_dedupes_categories(worker):
    doc = worker._queue_execution(
        trigger="manual",
        params={"platform": "random", "caption": "", "post_mode": "now",
                "category_mode": "selected",
                "selected_category_ids": ["a", "a", "b", ""]},
    )
    assert doc["params"]["category_mode"] == "selected"
    assert doc["params"]["selected_category_ids"] == ["a", "b"]


def test_legacy_queue_execution_defaults_category_to_random(worker):
    doc = worker._queue_execution(
        trigger="manual",
        params={"platform": "random", "caption": "", "post_mode": "now"},
    )
    assert doc["params"]["category_mode"] == "random"
    assert doc["params"]["selected_category_ids"] == []


def test_post_with_categories_never_calls_account_info_queries(worker, db):
    """The category rotation is pure MongoDB work — the quota contract still
    holds: only upload + createPost spend requests."""
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    cat = make_category(db, "Coran")
    make_slice(db, category_id=cat)
    doc = queue_post(worker, platform="random")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    client = FakeBufferClient.instances[-1]
    kinds = [k for k, _ in client.calls]
    assert "orgs" not in kinds
    assert "channels" not in kinds
    assert kinds.count("upload") == 1
    assert kinds.count("create") == 1


# --- Buffer request log (quota audit) ------------------------------------------


def test_buffer_requests_logged_with_name_and_status(worker, db):
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)
    doc = queue_post(worker, platform="ch-tt")
    worker.tick()
    wait_final(db, str(doc["_id"]))
    logs = list(db["buffer_request_logs"].find({}))
    names = sorted(l["name"] for l in logs)
    assert names == ["Create post on TikTok - Coran TikTok", "Upload video to Buffer"]
    assert all(l["status"] == "success" for l in logs)
    assert all(l.get("created_at") is not None for l in logs)


def test_failed_request_logged_as_failed(worker, db, monkeypatch):
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)

    class BoomClient(FakeBufferClient):
        def upload_video_from_url(self, **kw):
            if self.on_request:
                self.on_request("Upload video to Buffer", False, "upload exploded")
            raise BufferAPIError("upload exploded")

    monkeypatch.setattr(poster_mod, "BufferClient", BoomClient)
    doc = queue_post(worker, platform="ch-tt")
    worker.tick()
    wait_final(db, str(doc["_id"]))
    log = db["buffer_request_logs"].find_one({"status": "failed"})
    assert log is not None
    assert log["name"] == "Upload video to Buffer"
    assert "upload exploded" in log["detail"]


def test_request_log_failure_never_breaks_posting(worker, db, monkeypatch):
    configure(db)
    seed_account_cache(db)
    make_caption(db, "c1")
    make_slice(db)

    class BrokenLogs:
        def __getitem__(self, name):
            raise RuntimeError("mongo exploded")

    class NoLogClient(FakeBufferClient):
        pass

    # _log_buffer_request must swallow collection errors entirely.
    original = worker.request_logs
    worker.request_logs = BrokenLogs()
    monkeypatch.setattr(poster_mod, "BufferClient", NoLogClient)
    try:
        doc = queue_post(worker, platform="ch-tt")
        worker.tick()
        final = wait_final(db, str(doc["_id"]))
        assert final["status"] == "success", final.get("error_message")
    finally:
        worker.request_logs = original


# --- Auto scheduling ----------------------------------------------------------------


def test_auto_post_scheduled_when_due(worker, db):
    configure(db, enabled=True, interval_minutes=30,
              next_post_at=utcnow() - timedelta(minutes=1))
    worker.tick()
    doc = db["executions"].find_one({"kind": "post", "trigger": "auto"})
    assert doc is not None
    cfg = db["autopost_config"].find_one({"_id": "global"})
    assert cfg["next_post_at"] > utcnow()
    assert cfg["last_auto_post_id"] == str(doc["_id"])


def test_auto_post_not_scheduled_when_disabled(worker, db):
    configure(db, enabled=False, next_post_at=utcnow() - timedelta(minutes=5))
    worker.tick()
    assert db["executions"].find_one({"kind": "post"}) is None


def test_auto_post_snapshots_no_caption_text(worker, db):
    """Auto posts must NOT snapshot the caption — the caption policy is
    resolved by the worker at post time (caption library may change)."""
    configure(db, enabled=True, interval_minutes=30,
              next_post_at=utcnow() - timedelta(minutes=1))
    worker.tick()
    doc = db["executions"].find_one({"kind": "post", "trigger": "auto"})
    assert doc is not None
    assert doc["params"]["caption"] == ""


def test_legacy_queue_draft_mode_normalized_to_now(worker, db):
    """Direct publishing only: a config saved by an older UI with
    post_mode "queue"/"draft" must be normalized to "now" so every post
    goes live on the page immediately (shareNow), never scheduled."""
    configure(db, enabled=True, post_mode="draft",
              next_post_at=utcnow() - timedelta(minutes=1))
    cfg = db["autopost_config"].find_one({"_id": "global"})
    assert cfg["post_mode"] == "draft"  # legacy value in the DB
    worker.tick()
    cfg = db["autopost_config"].find_one({"_id": "global"})
    assert cfg["post_mode"] == "now"
    doc = db["executions"].find_one({"kind": "post", "trigger": "auto"})
    assert doc is not None
    assert doc["params"]["post_mode"] == "now"


# --- Recovery / claims -----------------------------------------------------------------


def test_recover_stale_releases_claims(worker, db):
    configure(db)
    slice_id = make_slice(db)
    oid = mongomock.ObjectId()
    db["executions"].insert_one({
        "_id": oid, "kind": "post", "status": "running", "trigger": "manual",
        "created_at": utcnow(), "run_label": "post-dead",
    })
    db["execution_slices"].update_one(
        {"_id": slice_id}, {"$set": {"post_claim": {"execution_id": str(oid), "claimed_at": utcnow()}}}
    )
    worker.recover_stale()
    assert db["executions"].find_one({"_id": oid})["status"] == "failed"
    assert "post_claim" not in db["execution_slices"].find_one({"_id": slice_id})


# --- BufferClient (network mocked) -------------------------------------------------------


class FakeResponse:
    def __init__(self, status_code=200, json_data=None, text=""):
        self.status_code = status_code
        self._json = json_data
        self.text = text or (str(json_data) if json_data else "")
        self.headers = {}

    def json(self):
        if self._json is None:
            raise ValueError("no json")
        return self._json


def test_buffer_client_graphql_shape(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"url": url, "headers": headers, "json": json})
        return FakeResponse(200, {"data": {"channels": [{"id": "c1"}]}})

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    client = BufferClient("secret-key")
    data = client.graphql("query { channels { id } }")
    assert data == {"channels": [{"id": "c1"}]}
    assert captured["url"] == "https://api.buffer.com"
    assert captured["headers"]["Authorization"] == "Bearer secret-key"
    assert captured["json"] == {"query": "query { channels { id } }", "variables": {}}


def test_buffer_client_on_request_reports_success_and_failure(monkeypatch):
    events = []

    def fake_post(url, headers=None, json=None, timeout=None):
        body = json or {}
        if "boom" in str(body.get("query", "")):
            return FakeResponse(200, {"errors": [{"message": "boom"}]})
        return FakeResponse(200, {"data": {"ok": True}})

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    client = BufferClient("k", on_request=lambda name, ok, detail: events.append((name, ok, detail)))

    data = client.graphql("query ok", name="Test success")
    assert data == {"ok": True}
    with pytest.raises(BufferAPIError):
        client.graphql("query boom", name="Test failure")
    assert events == [
        ("Test success", True, ""),
        ("Test failure", False, "Buffer API error: boom"),
    ]


def test_buffer_client_on_request_never_raises(monkeypatch):
    def bad_callback(name, ok, detail):
        raise RuntimeError("callback exploded")

    monkeypatch.setattr(
        "worker.buffer_client.requests.post",
        lambda *a, **kw: FakeResponse(200, {"data": {"ok": True}}),
    )
    client = BufferClient("k", on_request=bad_callback)
    assert client.graphql("query { x }") == {"ok": True}


def test_buffer_client_raises_on_graphql_errors(monkeypatch):
    monkeypatch.setattr(
        "worker.buffer_client.requests.post",
        lambda *a, **kw: FakeResponse(200, {"errors": [{"message": "Not authorized"}]}),
    )
    with pytest.raises(BufferAPIError, match="Not authorized"):
        BufferClient("k").graphql("query { x }")


def test_buffer_client_401(monkeypatch):
    monkeypatch.setattr(
        "worker.buffer_client.requests.post",
        lambda *a, **kw: FakeResponse(401, {"errors": [{"message": "no"}]}),
    )
    with pytest.raises(BufferAPIError, match="401"):
        BufferClient("bad").graphql("query { x }")


def test_buffer_client_create_post_payload(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"url": url, "json": json})
        return FakeResponse(200, {
            "data": {"createPost": {"post": {"id": "p1", "dueAt": "soon"}}}
        })

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    events = []
    post = BufferClient("k", on_request=lambda n, ok, d: events.append((n, ok))).create_post(
        channel_id="ch1", text="hello", video_asset_id="a1", mode="queue"
    )
    assert post == {"id": "p1", "dueAt": "soon"}
    variables = captured["json"]["variables"]
    assert variables["input"]["channelId"] == "ch1"
    assert variables["input"]["text"] == "hello"
    assert variables["input"]["mode"] == "addToQueue"
    assert variables["input"]["schedulingType"] == "automatic"
    assert variables["input"]["assets"] == [{"video": {"id": "a1"}}]
    # no service → no metadata key at all (TikTok needs none)
    assert "metadata" not in variables["input"]
    assert events == [("Create Buffer post", True)]


def test_buffer_client_create_post_share_now_instagram(monkeypatch):
    """Direct publish + Buffer's REQUIRED Instagram metadata (reel type).

    Regression tests for the two live-API failures found during the real
    post test: shareNow mode (publish immediately) and the mandatory
    metadata.instagram.type — Buffer rejects Instagram posts without it
    ("Instagram posts require a type (post, story, or reel)").
    """
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"json": json})
        return FakeResponse(200, {
            "data": {"createPost": {"post": {"id": "p1", "dueAt": "now"}}}
        })

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    events = []
    post = BufferClient("k", on_request=lambda n, ok, d: events.append((n, ok, d))).create_post(
        channel_id="ch-ig", text="salam", video_asset_id="a1",
        service="instagram", mode="now",
        request_name="Create post on Instagram - Coran IG",
    )
    assert post == {"id": "p1", "dueAt": "now"}
    post_input = captured["json"]["variables"]["input"]
    assert post_input["mode"] == "shareNow"
    assert post_input["metadata"] == {
        "instagram": {"type": "reel", "shouldShareToFeed": True},
    }
    assert events == [("Create post on Instagram - Coran IG", True, "")]


def test_buffer_client_create_post_facebook_metadata(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"json": json})
        return FakeResponse(200, {
            "data": {"createPost": {"post": {"id": "p3"}}}
        })

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    BufferClient("k").create_post(
        channel_id="ch-fb", text="f", video_asset_id="a1",
        service="facebook", mode="now",
    )
    post_input = captured["json"]["variables"]["input"]
    assert post_input["mode"] == "shareNow"
    assert post_input["metadata"] == {"facebook": {"type": "reel"}}


def test_buffer_client_queries_use_buffer_scalar_types():
    """Regression test for the live-API validation error:
    'Variable "$organizationId" of type "ID!" used in position expecting
    type "OrganizationId!"' — Buffer ids use dedicated GraphQL scalars.
    """
    assert "($organizationId: OrganizationId!)" in BufferClient.CHANNELS_QUERY
    assert "($organizationId: OrganizationId!, $ids: [AssetId!]!)" \
        in BufferClient.ASSETS_QUERY
    assert ": ID!" not in BufferClient.CHANNELS_QUERY
    assert ": ID!" not in BufferClient.ASSETS_QUERY


def test_buffer_client_upload_logs_request(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"url": url, "headers": headers, "json": json})
        return FakeResponse(201, {"id": "asset-9", "status": "ready"})

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    events = []
    asset = BufferClient("k", on_request=lambda n, ok, d: events.append((n, ok))).upload_video_from_url(
        url="https://v.mp4", name="v.mp4", organization_id="org1"
    )
    assert asset == {"id": "asset-9", "status": "ready"}
    assert captured["url"] == "https://uploads.buffer.com/uploads/url"
    assert captured["headers"]["Prefer"] == "wait=30"
    assert captured["json"]["metadata"]["organizationId"] == "org1"
    assert events == [("Upload video to Buffer", True)]


def test_buffer_client_upload_failure_logged(monkeypatch):
    monkeypatch.setattr(
        "worker.buffer_client.requests.post",
        lambda *a, **kw: FakeResponse(400, {"message": "bad url"}),
    )
    events = []
    with pytest.raises(BufferAPIError):
        BufferClient("k", on_request=lambda n, ok, d: events.append((n, ok, d))).upload_video_from_url(
            url="https://v.mp4", name="v.mp4", organization_id="org1"
        )
    assert events and events[0][0] == "Upload video to Buffer" and events[0][1] is False


def test_buffer_client_upload_missing_id(monkeypatch):
    monkeypatch.setattr(
        "worker.buffer_client.requests.post",
        lambda *a, **kw: FakeResponse(201, {"status": "processing"}),
    )
    with pytest.raises(BufferAPIError, match="asset id"):
        BufferClient("k").upload_video_from_url(
            url="https://v.mp4", name="v.mp4", organization_id="org1"
        )


def test_extract_asset_id_nested():
    assert _extract_asset_id({"data": {"asset": {"id": "x"}}}) == "x"
    assert _extract_asset_id({"id": "y"}) == "y"
    assert _extract_asset_id({"nothing": True}) is None


def test_buffer_client_wait_asset_ready_polls(monkeypatch):
    calls = {"n": 0}

    def fake_post(url, headers=None, json=None, timeout=None):
        calls["n"] += 1
        if calls["n"] < 3:
            return FakeResponse(200, {"data": {"assets": {"edges": [
                {"node": {"id": "a", "status": "processing", "type": "video"}}]}}})
        return FakeResponse(200, {"data": {"assets": {"edges": [
            {"node": {"id": "a", "status": "ready", "type": "video"}}]}}})

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    monkeypatch.setattr("worker.buffer_client.time.sleep", lambda s: None)
    events = []
    asset = BufferClient("k", on_request=lambda n, ok, d: events.append((n, ok))).wait_asset_ready(
        organization_id="org1", asset_id="a", timeout_s=30
    )
    assert asset["status"] == "ready"
    assert calls["n"] == 3
    # every poll is one recorded request with its quota-audit name
    assert [e[0] for e in events] == ["Check video processing status"] * 3
