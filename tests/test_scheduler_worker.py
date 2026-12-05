"""Tests for the background scheduler worker (worker/scheduler.py).

Runs fully offline against mongomock. Pipeline subprocesses are faked
with tiny `bash -c` commands via ``_build_command`` so the full spawn →
capture → finalize lifecycle is exercised without the real pipeline.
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

from worker.scheduler import (  # noqa: E402
    DEFAULT_CONFIG,
    DEFAULT_PARAMS,
    RunHandle,
    SchedulerWorker,
    effective_params,
    utcnow,
)


@pytest.fixture()
def db():
    return mongomock.MongoClient().get_database("qvg_test")


@pytest.fixture()
def worker(db):
    w = SchedulerWorker(db, max_run_seconds=60)
    return w


# --- effective_params ---------------------------------------------------------


def test_effective_params_defaults():
    assert effective_params(None) == DEFAULT_PARAMS


def test_effective_params_merge_and_coercion():
    p = effective_params({
        "audio_count": "3",
        "clips_per_audio": 2,
        "clip_duration": "",
        "log_level": "debug",
        "junk": "ignored",
    })
    assert p["audio_count"] == 3
    assert p["clips_per_audio"] == 2
    assert p["clip_duration"] is None
    assert p["log_level"] == "DEBUG"
    assert "junk" not in p


def test_effective_params_smoke_test_overrides():
    p = effective_params({"audio_count": 5, "clips_per_audio": 4, "smoke_test": True})
    assert p["audio_count"] == 1
    assert p["clips_per_audio"] == 1
    assert p["clip_duration"] == 15
    assert p["recency_decay_minutes"] == 1


def test_effective_params_category_cooldown_zero_allowed():
    p = effective_params({"category_cooldown": 0})
    assert p["category_cooldown"] == 0


def test_effective_params_invalid():
    with pytest.raises(ValueError):
        effective_params({"audio_count": -1})
    with pytest.raises(ValueError):
        effective_params({"audio_count": "abc"})


# --- config ---------------------------------------------------------------------


def test_load_config_creates_default(worker):
    cfg = worker._load_config()
    assert cfg["_id"] == "global"
    assert cfg["enabled"] is False
    assert cfg["interval_minutes"] == 60
    assert cfg["max_concurrent_runs"] == 1
    assert worker.config.count_documents({}) == 1


def test_load_config_merges_new_defaults(db):
    # Simulate an old doc written before a new field existed.
    db["scheduler_config"].insert_one({
        "_id": "global", "enabled": True, "interval_minutes": 30,
        "params": {"audio_count": 2}, "next_run_at": None,
    })
    w = SchedulerWorker(db)
    cfg = w._load_config()
    assert cfg["max_concurrent_runs"] == 1  # new default merged in
    assert cfg["params"]["audio_count"] == 2


# --- heartbeat -------------------------------------------------------------------


def test_heartbeat(worker):
    worker._load_config()
    worker._heartbeat()
    doc = worker.config.find_one({"_id": "global"})
    assert doc["last_heartbeat_at"] is not None
    assert doc["worker_id"] == worker.worker_id


# --- queue processing --------------------------------------------------------------


def _insert_queued_run(db, trigger="manual", **overrides):
    doc = {
        "status": "queued",
        "trigger": trigger,
        "run_label": f"{trigger}-test",
        "github_run_id": f"{trigger}-test",
        "params": dict(DEFAULT_PARAMS),
        "created_at": utcnow(),
        "started_at": None,
        "completed_at": None,
        "success_count": 0,
        "failed_count": 0,
        "total_slices": 0,
        "cancel_requested": False,
        "pid": None,
        "heartbeat_at": None,
    }
    doc.update(overrides)
    return db["executions"].insert_one(doc).inserted_id


def test_tick_starts_queued_run(worker, db, monkeypatch):
    started = []
    monkeypatch.setattr(worker, "_spawn_run", lambda doc: started.append(doc))

    oid = _insert_queued_run(db)
    worker._load_config()
    worker.tick()

    assert [str(d["_id"]) for d in started] == [str(oid)]
    doc = db["executions"].find_one({"_id": oid})
    assert doc["status"] == "starting"  # atomically claimed
    # No leadership lock doc needed: single worker takes it automatically.


def test_tick_respects_max_concurrent(worker, db, monkeypatch):
    monkeypatch.setattr(worker, "_spawn_run", lambda doc: None)
    worker._load_config()
    worker.config.update_one({"_id": "global"}, {"$set": {"max_concurrent_runs": 1}})

    # One already-active run (fake handle, thread=None so _reap keeps it).
    busy = _insert_queued_run(db, run_label="busy")
    worker._handles[str(busy)] = RunHandle(str(busy), "busy")

    pending = _insert_queued_run(db, run_label="pending")
    worker.tick()

    assert db["executions"].find_one({"_id": pending})["status"] == "queued"


def test_cancel_queued_run_before_start(worker, db, monkeypatch):
    monkeypatch.setattr(worker, "_spawn_run", lambda doc: None)
    worker._load_config()
    oid = _insert_queued_run(db, cancel_requested=True)

    worker.tick()

    doc = db["executions"].find_one({"_id": oid})
    assert doc["status"] == "canceled"
    assert doc["cancel_requested"] is False
    logs = db["execution_logs"].find_one({"_id": oid})
    assert any("canceled before start" in line for line in logs["lines"])


# --- auto scheduling ----------------------------------------------------------------


def test_auto_run_due_queues_execution_and_advances_next_run(worker, db, monkeypatch):
    queued = []
    monkeypatch.setattr(worker, "_spawn_run", lambda doc: queued.append(doc))
    worker._load_config()
    worker.config.update_one({"_id": "global"}, {"$set": {
        "enabled": True,
        "interval_minutes": 60,
        "next_run_at": utcnow() - timedelta(minutes=1),  # overdue
    }})

    worker.tick()

    assert len(queued) == 1
    doc = queued[0]
    assert doc["trigger"] == "auto"
    assert db["executions"].find_one({"_id": doc["_id"]})["status"] == "starting"
    cfg = worker.config.find_one({"_id": "global"})
    assert cfg["next_run_at"] > utcnow()
    assert cfg["next_run_at"] <= utcnow() + timedelta(minutes=60)
    assert cfg["last_auto_run_id"] == str(doc["_id"])


def test_auto_run_due_waits_for_free_slot(worker, db, monkeypatch):
    monkeypatch.setattr(worker, "_spawn_run", lambda doc: None)
    worker._load_config()
    worker.config.update_one({"_id": "global"}, {"$set": {
        "enabled": True,
        "interval_minutes": 60,
        "next_run_at": utcnow() - timedelta(minutes=1),
    }})
    busy = _insert_queued_run(db, run_label="busy")
    worker._handles[str(busy)] = RunHandle(str(busy), "busy")

    before = worker.executions.count_documents({"trigger": "auto"})
    worker.tick()
    assert worker.executions.count_documents({"trigger": "auto"}) == before
    # next_run_at stays in the past (due, waiting for a free slot).
    assert worker.config.find_one({"_id": "global"})["next_run_at"] <= utcnow()


def test_auto_run_disabled_does_not_queue(worker, db, monkeypatch):
    queued = []
    monkeypatch.setattr(worker, "_spawn_run", lambda doc: queued.append(doc))
    worker._load_config()
    worker.config.update_one({"_id": "global"}, {"$set": {
        "enabled": False,
        "next_run_at": utcnow() - timedelta(minutes=1),
    }})

    worker.tick()
    assert queued == []


def test_next_run_rearmed_when_missing(worker, db):
    worker._load_config()
    worker.config.update_one({"_id": "global"}, {"$set": {"enabled": True}})
    worker._advance_next_run(interval_minutes=5)
    cfg = worker.config.find_one({"_id": "global"})
    assert cfg["next_run_at"] is not None
    assert cfg["next_run_at"] <= utcnow() + timedelta(minutes=5)


# --- stale-run recovery ----------------------------------------------------------------


def test_recover_stale_runs_marks_orphans_failed(worker, db):
    oid = _insert_queued_run(db, trigger="manual", status="running",
                             run_label="orphan", github_run_id="orphan")
    gh_oid = _insert_queued_run(db, trigger="github", status="running",
                                run_label="gh-run", github_run_id="12345")

    worker._recover_stale_runs()

    doc = db["executions"].find_one({"_id": oid})
    assert doc["status"] == "failed"
    assert "restarted" in doc["error_message"]
    # GitHub Actions runs are never touched.
    assert db["executions"].find_one({"_id": gh_oid})["status"] == "running"


# --- leadership -------------------------------------------------------------------------


def test_second_worker_defers_to_leader(db):
    w1 = SchedulerWorker(db)
    w1._renew_leadership()
    assert w1._is_leader is True

    w2 = SchedulerWorker(db)
    w2._renew_leadership()
    assert w2._is_leader is False
    assert w1._is_leader is True


# --- full lifecycle with a fake pipeline -------------------------------------------------


def test_run_process_full_lifecycle(worker, db, monkeypatch):
    monkeypatch.setattr(
        worker, "_build_command",
        lambda execution_id, eff: ["bash", "-c", "echo step-one; echo step-two 1>&2; exit 0"],
    )
    doc = db["executions"].find_one({"_id": _insert_queued_run(db, status="starting")})
    worker._spawn_run(doc)
    handle = worker._handles[str(doc["_id"])]
    handle.thread.join(timeout=15)
    assert not handle.thread.is_alive()

    final = db["executions"].find_one({"_id": doc["_id"]})
    # The fake pipeline never marks itself done → worker marks it failed.
    assert final["status"] == "failed"
    assert "exited unexpectedly" in final["error_message"]

    logs = db["execution_logs"].find_one({"_id": doc["_id"]})
    joined = "\n".join(logs["lines"])
    assert "step-one" in joined
    assert "step-two" in joined
    assert "pipeline process exited with code 0" in joined
    assert final["cancel_requested"] is False
    assert final["heartbeat_at"] is not None


def test_run_process_cancel_mid_run(worker, db, monkeypatch):
    monkeypatch.setattr(
        worker, "_build_command",
        lambda execution_id, eff: ["bash", "-c", "echo starting; sleep 30"],
    )
    doc = db["executions"].find_one({"_id": _insert_queued_run(db, status="starting")})
    worker._spawn_run(doc)
    eid = str(doc["_id"])
    handle = worker._handles[eid]

    # Wait until the fake pipeline is running, then request a cancel.
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if db["executions"].find_one({"_id": doc["_id"]})["status"] == "running":
            break
        time.sleep(0.05)
    db["executions"].update_one({"_id": doc["_id"]}, {"$set": {"cancel_requested": True}})

    worker._handle_cancels()
    worker._check_timeouts()
    handle.thread.join(timeout=15)
    assert not handle.thread.is_alive()

    final = db["executions"].find_one({"_id": doc["_id"]})
    assert final["status"] == "canceled"
    logs = "\n".join(db["execution_logs"].find_one({"_id": doc["_id"]})["lines"])
    assert "SIGTERM" in logs


def test_append_logs_caps_and_marks_truncated(worker):
    from bson import ObjectId
    oid = str(ObjectId())
    lines = [f"line-{i}" for i in range(60)]
    for i in range(0, len(lines), 10):
        worker._append_logs(oid, lines[i:i + 10])
    doc = worker.logs.find_one({"_id": ObjectId(oid)})
    assert doc["line_count"] == 60
    assert doc["truncated"] is False
    assert len(doc["lines"]) == 60

    # Exceed the cap with a small monkeypatched limit.
    import worker.scheduler as sched
    orig = sched.MAX_LOG_LINES
    sched.MAX_LOG_LINES = 5
    try:
        worker._append_logs(oid, lines)
        doc = worker.logs.find_one({"_id": ObjectId(oid)})
        assert doc["lines"][-1] == "line-59"
        assert len(doc["lines"]) == 5
        assert doc["truncated"] is True
    finally:
        sched.MAX_LOG_LINES = orig


def test_finalize_leaves_pipeline_marked_status(worker, db):
    # Pipeline marked the run itself (normal success path).
    oid = _insert_queued_run(db, status="success")
    handle = RunHandle(str(oid), "test")
    worker._handles[str(oid)] = handle
    worker._finalize(handle, returncode=0)
    doc = db["executions"].find_one({"_id": oid})
    assert doc["status"] == "success"
    assert doc["cancel_requested"] is False
    assert doc.get("error_message") is None
