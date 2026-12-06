"""Tests for the Buffer auto-post lane (worker/poster.py + buffer_client.py).

Runs fully offline against mongomock. BufferClient is replaced by a fake
that records calls, so the whole queue → claim → upload → createPost →
mark-posted lifecycle is exercised without any network access.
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

    def __init__(self, api_key: str, **_kw) -> None:
        assert api_key, "worker must always pass a key"
        self.api_key = api_key
        self.calls: list[tuple[str, dict]] = []
        self.organizations = [{"id": "org1", "name": "Test Org"}]
        self.channels = [
            {"id": "ch-tt", "name": "Coran TikTok", "service": "tiktok", "type": "channel"},
            {"id": "ch-ig", "name": "Coran IG", "service": "instagram", "type": "channel"},
        ]
        self.asset = {"id": "asset-123", "status": "ready"}
        self.post = {"id": "buf-post-1", "dueAt": "2026-12-06T00:00:00.000Z"}
        self.create_calls: list[dict] = []
        FakeBufferClient.instances.append(self)

    def get_organizations(self):
        self.calls.append(("orgs", {}))
        return self.organizations

    def get_channels(self, organization_id):
        self.calls.append(("channels", {"org": organization_id}))
        return self.channels

    def upload_video_from_url(self, *, url, name, organization_id):
        self.calls.append(("upload", {"url": url, "name": name}))
        return dict(self.asset)

    def wait_asset_ready(self, **_kw):
        self.calls.append(("wait", {}))
        return dict(self.asset)

    def create_post(self, *, channel_id, text, video_asset_id, service="",
                    mode="now", due_at=None):
        self.create_calls.append({
            "channel_id": channel_id,
            "text": text,
            "asset": video_asset_id,
            "service": service,
            "mode": mode,
        })
        self.calls.append(("create", {"channel": channel_id}))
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


def make_slice(db, *, posted_in=None, posted_platform=None, bad=False,
               url="https://vid.mp4", name="Sourate 1"):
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
    if posted_in is not None:
        doc["posted_in"] = posted_in
    if posted_platform is not None:
        doc["posted_platform"] = posted_platform
    db["execution_slices"].insert_one(doc)
    return oid


def queue_post(worker, *, platform="random", caption="", post_mode="now"):
    return worker._queue_execution(
        trigger="manual",
        params={"platform": platform, "caption": caption, "post_mode": post_mode},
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
    assert db["autopost_config"].find_one({"_id": "global"}) is not None


def test_config_invalid_enums_sanitized(worker, db):
    db["autopost_config"].insert_one({
        "_id": "global", "enabled": True, "interval_minutes": 5,
        "max_concurrent_posts": 2, "platform_target": "myspace",
        "post_mode": "teleport", "caption": "x", "buffer_api_key": "k",
    })
    cfg = worker._load_config()
    assert cfg["platform_target"] == "random"
    assert cfg["post_mode"] == "now"


# --- Video claiming (atomic findOneAndUpdate) ----------------------------------


def test_claim_excludes_posted_bad_and_claimed(worker, db):
    fresh = make_slice(db)
    make_slice(db, posted_in="Coran TikTok")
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
    slice_id = make_slice(db, name="Al-Kahf")
    doc = queue_post(worker, platform="tiktok", caption="{{audio_name}} #coran")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    slice_doc = db["execution_slices"].find_one({"_id": slice_id})
    assert slice_doc["posted_in"] == "Coran TikTok"
    assert slice_doc["posted_platform"] == "tiktok"
    assert slice_doc["buffer_post_id"] == "buf-post-1"
    assert "post_claim" not in slice_doc
    assert final["success_count"] == 1
    client = FakeBufferClient.instances[-1]
    assert client.create_calls[0]["channel_id"] == "ch-tt"
    assert client.create_calls[0]["text"] == "Al-Kahf #coran"
    assert client.create_calls[0]["mode"] == "now"
    # the channel's platform is forwarded so the real client can send
    # Buffer's required per-platform metadata (instagram reel type…)
    assert client.create_calls[0]["service"] == "tiktok"


def test_post_random_picks_least_posted_platform(worker, db):
    configure(db)
    # Instagram already has 2 posted videos, TikTok has 1 → random must pick TikTok.
    # (balancing counts the posted_platform field the poster itself maintains)
    for i in range(2):
        make_slice(db, posted_in="Coran IG", posted_platform="instagram")
    make_slice(db, posted_in="Coran TikTok", posted_platform="tiktok")
    fresh = make_slice(db)
    doc = queue_post(worker, platform="random")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    assert final["posted_platform"] == "tiktok"
    slice_doc = db["execution_slices"].find_one({"_id": fresh})
    assert slice_doc["posted_platform"] == "tiktok"


def test_post_skipped_when_no_videos(worker, db):
    configure(db)
    doc = queue_post(worker)
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "skipped"
    assert "no unposted video" in (final.get("error_message") or "")


def test_post_failed_without_api_key(worker, db, monkeypatch):
    monkeypatch.delenv("BUFFER_API_KEY", raising=False)
    configure(db, buffer_api_key="")
    make_slice(db)
    doc = queue_post(worker)
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "no Buffer API key" in (final.get("error_message") or "")


def test_post_failed_when_platform_channel_missing(worker, db):
    configure(db)
    make_slice(db)
    doc = queue_post(worker, platform="facebook")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "facebook" in (final.get("error_message") or "")
    # claim released
    assert db["execution_slices"].find_one({"post_claim": {"$exists": True}}) is None


def test_api_key_falls_back_to_env(worker, db, monkeypatch):
    monkeypatch.setenv("BUFFER_API_KEY", "env-key")
    configure(db, buffer_api_key="")
    make_slice(db)
    doc = queue_post(worker)
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    assert FakeBufferClient.instances[-1].api_key == "env-key"


def test_failure_releases_claim(worker, db, monkeypatch):
    configure(db)
    make_slice(db)

    class BoomClient(FakeBufferClient):
        def upload_video_from_url(self, **kw):
            raise BufferAPIError("upload exploded")

    monkeypatch.setattr(poster_mod, "BufferClient", BoomClient)
    doc = queue_post(worker, platform="tiktok")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "failed"
    assert "upload exploded" in (final.get("error_message") or "")
    # The claimed video is released so a later run can retry it.
    assert db["execution_slices"].find_one({"post_claim": {"$exists": True}}) is None


def test_max_concurrent_posts_respected(worker, db):
    configure(db, max_concurrent_posts=1)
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
    post = BufferClient("k").create_post(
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
    post = BufferClient("k").create_post(
        channel_id="ch-ig", text="salam", video_asset_id="a1",
        service="instagram", mode="now",
    )
    assert post == {"id": "p1", "dueAt": "now"}
    post_input = captured["json"]["variables"]["input"]
    assert post_input["mode"] == "shareNow"
    assert post_input["metadata"] == {
        "instagram": {"type": "reel", "shouldShareToFeed": True},
    }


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


def test_default_caption_used_when_config_caption_empty(worker, db):
    """A post with no caption anywhere still publishes a fitting Quran
    caption (DEFAULT_CAPTION) instead of going out bare."""
    configure(db, caption="")
    make_slice(db)
    doc = queue_post(worker, platform="tiktok", caption="")
    worker.tick()
    final = wait_final(db, str(doc["_id"]))
    assert final["status"] == "success", final.get("error_message")
    client = FakeBufferClient.instances[-1]
    assert client.create_calls[0]["text"] == poster_mod.DEFAULT_CAPTION


def test_buffer_client_create_post_draft(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"json": json})
        return FakeResponse(200, {"data": {"createPost": {"post": {"id": "p2"}}}})

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    BufferClient("k").create_post(
        channel_id="ch1", text="d", video_asset_id="a1", mode="draft"
    )
    assert captured["json"]["variables"]["input"]["saveToDraft"] is True


def test_buffer_client_create_post_mutation_error(monkeypatch):
    monkeypatch.setattr(
        "worker.buffer_client.requests.post",
        lambda *a, **kw: FakeResponse(
            200, {"data": {"createPost": {"message": "Channel not found"}}}
        ),
    )
    with pytest.raises(BufferAPIError, match="Channel not found"):
        BufferClient("k").create_post(
            channel_id="chX", text="t", video_asset_id="a1"
        )


def test_buffer_client_upload_from_url(monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"url": url, "headers": headers, "json": json})
        return FakeResponse(201, {"id": "asset-9", "status": "ready"})

    monkeypatch.setattr("worker.buffer_client.requests.post", fake_post)
    asset = BufferClient("k").upload_video_from_url(
        url="https://v.mp4", name="v.mp4", organization_id="org1"
    )
    assert asset == {"id": "asset-9", "status": "ready"}
    assert captured["url"] == "https://uploads.buffer.com/uploads/url"
    assert captured["headers"]["Prefer"] == "wait=30"
    assert captured["json"]["metadata"]["organizationId"] == "org1"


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
    asset = BufferClient("k").wait_asset_ready(
        organization_id="org1", asset_id="a", timeout_s=30
    )
    assert asset["status"] == "ready"
    assert calls["n"] == 3
