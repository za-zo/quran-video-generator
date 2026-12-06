"""Background auto-production scheduler worker (Dokploy deployment).

Runs alongside the Next.js webapp inside the same container (see
``Dockerfile`` / ``docker/start.sh``) and replaces the GitHub Actions cron
as the thing that actually executes the video-generation pipeline.

Control flow
------------
1. The webapp (``/auto-run`` page) writes the scheduler settings to the
   ``scheduler_config`` collection: enabled toggle, interval (minutes),
   default run params, max concurrent runs.
2. Manual runs are inserted by the webapp (``POST /api/executions``) as
   execution documents with status ``queued``.
3. This worker polls MongoDB every ``POLL_SECONDS`` and:

   * updates a heartbeat so the webapp can show "scheduler online";
   * claims queued runs atomically (``queued -> starting -> running``)
     and starts up to ``max_concurrent_runs`` pipeline subprocesses;
   * when auto-production is enabled and ``next_run_at`` is due, queues
     an ``auto`` run and advances ``next_run_at`` by the interval;
   * captures each subprocess' combined stdout+stderr into the
     ``execution_logs`` collection so the webapp can stream logs live;
   * honours cancel requests (``cancel_requested`` flag) by sending
     SIGTERM to the subprocess process group — the pipeline marks the run
     and its pending slices as canceled itself;
   * enforces a per-run timeout and self-heals orphaned runs after a
     container restart.

Collections
-----------
``scheduler_config`` – single doc (``_id: "global"``): settings + next_run_at
                       + last heartbeat / last auto run bookkeeping.
``executions``       – one doc per run (owned by the pipeline; the worker and
                       webapp pre-create docs with status ``queued``).
``execution_logs``    – one doc per run (``_id`` == execution ``_id``): the
                       captured log lines, capped to the last
                       ``MAX_LOG_LINES`` lines.
``scheduler_lock``    – advisory leadership lock so two worker replicas can
                       never double-start the same queue (best-effort).

Run with::

    python worker/scheduler.py            # daemon
    python worker/scheduler.py --once     # single tick (smoke test)
"""

from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone as _timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from bson import ObjectId  # noqa: E402
from pymongo.database import Database  # noqa: E402

from src.database.mongo_client import get_db  # noqa: E402
from src.utils.logger import get_logger  # noqa: E402
from worker.poster import AutoPostWorker  # noqa: E402

log = get_logger("worker.scheduler")

# --- Constants --------------------------------------------------------------

CONFIG_ID = "global"
LOCK_ID = "global"

POLL_SECONDS = 5.0
HEARTBEAT_STALE_SECONDS = 30.0          # webapp: worker "offline" after this
LEADERSHIP_STALE_SECONDS = 30.0         # steal the advisory lock after this
FLUSH_MAX_LINES = 40                    # flush captured logs every N lines …
FLUSH_INTERVAL_S = 1.5                  # … or every N seconds while lines flow
MAX_LOG_LINES = 5000                    # keep only the last N log lines
MAX_LINE_CHARS = 4000                   # hard cap per stored log line
DEFAULT_MAX_RUN_SECONDS = 4 * 3600      # hard cap per pipeline run
SIGKILL_GRACE_SECONDS = 15.0            # SIGTERM -> wait -> SIGKILL

FINAL_STATUSES = ("success", "failed", "partial", "canceled")
LIVE_STATUSES = ("queued", "starting", "running")

LOG_LEVELS = ("INFO", "DEBUG", "WARNING", "ERROR")

# Default run params — mirrors the old GitHub Actions workflow_dispatch
# inputs (generate-videos.yml). None means "use config.example.yaml default".
DEFAULT_PARAMS: dict[str, Any] = {
    "audio_count": 1,
    "clips_per_audio": None,
    "clip_duration": None,
    "recency_decay_minutes": None,
    "category_cooldown": None,
    "log_level": "INFO",
    "smoke_test": False,
}

DEFAULT_CONFIG: dict[str, Any] = {
    "_id": CONFIG_ID,
    "enabled": False,
    "interval_minutes": 60,              # user requirement: 1h by default
    "max_concurrent_runs": 1,           # user requirement: 1 by default
    "params": dict(DEFAULT_PARAMS),
    "next_run_at": None,
    "last_auto_run_at": None,
    "last_auto_run_id": None,
    "updated_at": None,
}


def utcnow() -> datetime:
    """Naive-UTC now (Mongo stores naive UTC; keeps comparisons consistent)."""
    return datetime.now(_timezone.utc).replace(tzinfo=None)


def ts() -> str:
    """Timestamp prefix for log lines (matches the pipeline logger style)."""
    return datetime.now().strftime("%H:%M:%S")


def fmt_duration(seconds: float) -> str:
    if seconds < 60:
        return f"{seconds:.1f}s"
    minutes = int(seconds // 60)
    secs = int(round(seconds % 60))
    if minutes < 60:
        return f"{minutes}m {secs:02d}s"
    hours = minutes // 60
    return f"{hours}h {minutes % 60:02d}m"


def _to_int(value: Any, *, minimum: int | None = None, allow_zero: bool = False) -> int | None:
    """Coerce a config value to int; None/'' stay None. Raises on garbage."""
    if value is None or value == "":
        return None
    try:
        n = int(value)
    except (TypeError, ValueError):
        raise ValueError(f"expected an integer, got {value!r}")
    if n < 0 or (n == 0 and not allow_zero) or (minimum is not None and n < minimum):
        raise ValueError(f"out of range: {value!r}")
    return n


def effective_params(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Merge raw params over DEFAULT_PARAMS and apply smoke-test overrides.

    Same semantics as the old GitHub Actions workflow: a smoke test forces
    1 audio / 1 clip / 15s duration / 1min recency decay, overriding the
    three per-audio knobs. Resulting params are echoed on the execution
    document so the webapp always shows exactly what ran.
    """
    p = dict(DEFAULT_PARAMS)
    if isinstance(raw, dict):
        for key in list(p.keys()):
            if raw.get(key) is not None:
                p[key] = raw[key]

    p["audio_count"] = _to_int(p.get("audio_count"), minimum=1) or 1
    for key in ("clips_per_audio", "clip_duration", "recency_decay_minutes"):
        p[key] = _to_int(p.get(key), minimum=1)
    p["category_cooldown"] = _to_int(p.get("category_cooldown"), allow_zero=True)
    level = str(p.get("log_level") or "INFO").upper()
    p["log_level"] = level if level in LOG_LEVELS else "INFO"
    p["smoke_test"] = bool(p.get("smoke_test"))

    if p["smoke_test"]:
        p["audio_count"] = 1
        p["clips_per_audio"] = 1
        p["clip_duration"] = 15
        p["recency_decay_minutes"] = 1
    return p


# --- Run handle ---------------------------------------------------------------

class RunHandle:
    """Bookkeeping for one active pipeline subprocess (owned by one thread)."""

    def __init__(self, execution_id: str, label: str) -> None:
        self.execution_id = execution_id
        self.label = label
        self.thread: threading.Thread | None = None
        self.proc: subprocess.Popen | None = None
        self.started_monotonic = time.monotonic()
        self.terminate_requested = False   # worker-initiated termination
        self.cancel_requested = False      # … because the user asked to cancel
        self.timed_out = False             # … because of the run timeout
        self.terminated_at: float | None = None


# --- Worker --------------------------------------------------------------------

class SchedulerWorker:
    def __init__(self, db: Database, *, poll_seconds: float = POLL_SECONDS,
                 max_run_seconds: int | None = None) -> None:
        self.db = db
        self.config = db["scheduler_config"]
        self.executions = db["executions"]
        self.logs = db["execution_logs"]
        self.locks = db["scheduler_lock"]
        self.poll_seconds = poll_seconds
        self.max_run_seconds = max_run_seconds or int(
            os.environ.get("QVG_WORKER_MAX_RUN_SECONDS") or DEFAULT_MAX_RUN_SECONDS
        )
        # Unique per worker *instance* (not just per process): two workers in
        # the same process (tests) or the same host must not confuse the
        # advisory leadership lock.
        self.worker_id = f"{os.uname().nodename}:{os.getpid()}:{uuid.uuid4().hex[:6]}"
        self._handles: dict[str, RunHandle] = {}
        self._stop = threading.Event()
        self._is_leader = False
        self._last_due_wait_log = 0.0
        # Buffer social-publishing lane (worker/poster.py) — same process,
        # same advisory leadership: only the leader runs posts.
        self.poster = AutoPostWorker(db)

    # --- Public API -----------------------------------------------------------

    def run_forever(self) -> None:
        log.info("scheduler worker started (id=%s, poll=%.0fs, max_run=%ds)",
                 self.worker_id, self.poll_seconds, self.max_run_seconds)
        self._recover_stale_runs()
        self.poster.recover_stale()
        signal.signal(signal.SIGTERM, self._handle_signal)
        signal.signal(signal.SIGINT, self._handle_signal)
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception:
                log.exception("tick failed (continuing)")
            self._stop.wait(self.poll_seconds)
        self._shutdown_gracefully()

    def tick(self) -> None:
        self._renew_leadership()
        cfg = self._load_config()
        self._heartbeat()
        self._reap()
        self._handle_cancels()
        self._check_timeouts()

        if not self._is_leader:
            return  # another replica owns the queue; keep heartbeating only

        # --- Auto-post lane (Buffer social publishing) ------------------------
        # Isolated so a Buffer/API hiccup can never stall video production.
        try:
            self.poster.tick()
        except Exception:
            log.exception("auto-post tick failed (continuing)")

        active = len(self._handles)
        max_concurrent = self._clamp_max_concurrent(cfg.get("max_concurrent_runs"))
        slots = max(0, max_concurrent - active)

        # 1. Scheduled auto run due? (queue it first so it can start this tick)
        if cfg.get("enabled"):
            self._maybe_schedule_auto(cfg, slots)

        # 2. Start queued runs (oldest first — manual FIFO) up to free slots.
        self._start_queued(max(0, max_concurrent - len(self._handles)))

    # --- Config -----------------------------------------------------------------

    def _load_config(self) -> dict[str, Any]:
        doc = self.config.find_one({"_id": CONFIG_ID})
        if doc is None:
            doc = dict(DEFAULT_CONFIG)
            self.config.insert_one(doc)
            log.info("created default scheduler_config (auto-production disabled)")
        # Merge in any new default fields (forward compatibility).
        missing = {k: v for k, v in DEFAULT_CONFIG.items() if k not in doc and k != "_id"}
        if missing:
            self.config.update_one({"_id": CONFIG_ID}, {"$set": missing})
            doc.update(missing)
        params = dict(DEFAULT_PARAMS)
        params.update({k: v for k, v in (doc.get("params") or {}).items() if k in DEFAULT_PARAMS})
        doc["params"] = params
        return doc

    def _heartbeat(self) -> None:
        self.config.update_one(
            {"_id": CONFIG_ID},
            {"$set": {"last_heartbeat_at": utcnow(), "worker_id": self.worker_id}},
        )
        # Per-run heartbeats so the webapp can tell live runs from stale ones.
        for handle in list(self._handles.values()):
            self.executions.update_one(
                {"_id": ObjectId(handle.execution_id), "status": "running"},
                {"$set": {"heartbeat_at": utcnow()}},
            )

    def _clamp_max_concurrent(self, value: Any) -> int:
        try:
            n = int(value)
        except (TypeError, ValueError):
            n = 1
        return max(1, min(10, n))

    # --- Leadership (advisory lock so N replicas never double-start runs) ----

    def _renew_leadership(self) -> None:
        try:
            doc = self.locks.find_one({"_id": LOCK_ID})
            now = utcnow()
            if doc is None:
                self.locks.insert_one({"_id": LOCK_ID, "holder": self.worker_id, "heartbeat_at": now})
                self._is_leader = True
            elif doc.get("holder") == self.worker_id:
                self.locks.update_one({"_id": LOCK_ID}, {"$set": {"heartbeat_at": now}})
                self._is_leader = True
            else:
                last = doc.get("heartbeat_at")
                stale = last is None or (now - _naive(last)).total_seconds() > LEADERSHIP_STALE_SECONDS
                if stale:
                    updated = self.locks.find_one_and_update(
                        {"_id": LOCK_ID, "holder": doc.get("holder"), "heartbeat_at": last},
                        {"$set": {"holder": self.worker_id, "heartbeat_at": now}},
                    )
                    self._is_leader = updated is not None
                    if self._is_leader:
                        log.warning("stole scheduler leadership from %s", doc.get("holder"))
                else:
                    self._is_leader = False
        except Exception:
            log.exception("leadership renewal failed — continuing as leader")
            self._is_leader = True  # fail-open: single-replica deploys are the norm

    # --- Recovery ----------------------------------------------------------------

    def _recover_stale_runs(self) -> None:
        """Self-heal after a container restart.

        Runs with trigger ``auto``/``manual`` that are still ``running`` or
        ``starting`` were orphaned when the previous container died — their
        subprocesses are gone. Mark them failed and leave a log line so the
        operator sees what happened in the popup. Queued runs are kept:
        they are picked up on the first tick. GitHub-triggered runs are
        never touched (they may genuinely be running on Actions). Post
        executions (``kind: "post"``) are recovered by the poster lane,
        which also releases their video claims.
        """
        query = {"status": {"$in": ["running", "starting"]},
                 "trigger": {"$in": ["auto", "manual"]},
                 "kind": {"$ne": "post"}}
        for doc in self.executions.find(query):
            self.executions.update_one(
                {"_id": doc["_id"]},
                {"$set": {
                    "status": "failed",
                    "completed_at": utcnow(),
                    "error_message": "worker restarted while the run was active (process lost)",
                }},
            )
            self._append_logs(str(doc["_id"]), [
                f"{ts()}  [worker] container restarted while this run was active — marked failed",
            ])
            log.warning("recovered orphaned run %s -> failed", doc.get("run_label") or doc["_id"])

    # --- Scheduling -----------------------------------------------------------------

    def _maybe_schedule_auto(self, cfg: dict[str, Any], slots: int) -> None:
        next_at = _naive(cfg.get("next_run_at"))
        enabled = bool(cfg.get("enabled"))
        if not enabled:
            return
        if next_at is None:
            # Defensive re-arm (e.g. enabled directly in the DB).
            self._advance_next_run(interval_minutes=cfg.get("interval_minutes"))
            return
        now = utcnow()
        if next_at > now:
            return
        if slots <= 0:
            # Due but busy: keep next_run_at in the past; the UI shows
            # "waiting for a free slot". Retry on a later tick.
            if time.monotonic() - self._last_due_wait_log > 60:
                log.info("auto run due but no free slot (%d active)", len(self._handles))
                self._last_due_wait_log = time.monotonic()
            return
        doc = self._queue_execution(trigger="auto", params=cfg.get("params"))
        self._advance_next_run(interval_minutes=cfg.get("interval_minutes"), started_run=doc)
        log.info("scheduled auto run queued: %s", doc.get("run_label"))

    def _advance_next_run(self, *, interval_minutes: Any, started_run: dict | None = None) -> None:
        interval = 60
        try:
            interval = max(1, int(interval_minutes))
        except (TypeError, ValueError):
            pass
        now = utcnow()
        self.config.update_one(
            {"_id": CONFIG_ID},
            {"$set": {
                "next_run_at": now.replace(microsecond=0) + timedelta(minutes=interval),
                **({"last_auto_run_at": now, "last_auto_run_id": str(started_run["_id"])}
                   if started_run else {}),
            }},
        )

    def _queue_execution(self, *, trigger: str, params: dict | None, note: str | None = None) -> dict:
        """Insert a queued execution doc + its (empty) log doc."""
        eff = effective_params(params)
        oid = ObjectId()
        label = f"{trigger}-{utcnow():%Y%m%d-%H%M%S}"
        now = utcnow()
        doc = {
            "_id": oid,
            "status": "queued",
            "trigger": trigger,
            "run_label": label,
            "github_run_id": label,
            "params": eff,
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
        first_line = f"{ts()}  [worker] queued ({trigger})"
        if note:
            first_line += f" — {note}"
        self._append_logs(str(oid), [first_line])
        return doc

    # --- Queue processing ---------------------------------------------------------

    def _start_queued(self, slots: int) -> None:
        if slots <= 0:
            return
        docs = list(self.executions.find(
            {"status": "queued", "kind": {"$ne": "post"}}
        ).sort("created_at", 1).limit(slots))
        for doc in docs:
            execution_id = str(doc["_id"])
            if execution_id in self._handles:
                continue
            # Atomic claim: queued -> starting, so a parallel tick/replica
            # can never start the same run twice.
            claimed = self.executions.update_one(
                {"_id": doc["_id"], "status": "queued"},
                {"$set": {"status": "starting", "heartbeat_at": utcnow()}},
            )
            if claimed.matched_count != 1:
                continue
            if doc.get("cancel_requested"):
                self._cancel_execution(execution_id, "canceled before start")
                continue
            self._spawn_run(doc)

    def _spawn_run(self, doc: dict[str, Any]) -> None:
        execution_id = str(doc["_id"])
        trigger = doc.get("trigger") or "manual"
        params = doc.get("params") or {}
        label = doc.get("run_label") or f"{trigger}-{execution_id[-8:]}"
        handle = RunHandle(execution_id, label)
        thread = threading.Thread(
            target=self._run_process, args=(handle, trigger, params, label),
            name=f"run-{execution_id[-6:]}", daemon=True,
        )
        handle.thread = thread
        self._handles[execution_id] = handle
        thread.start()

    def _build_command(self, execution_id: str, eff: dict[str, Any]) -> list[str]:
        cmd = [
            sys.executable, str(ROOT / "main.py"), "generate",
            "--execution-id", execution_id,
            "--audio-count", str(eff["audio_count"]),
        ]
        if eff.get("clips_per_audio") is not None:
            cmd += ["--clips-per-audio", str(eff["clips_per_audio"])]
        if eff.get("clip_duration") is not None:
            cmd += ["--clip-duration", str(eff["clip_duration"])]
        if eff.get("recency_decay_minutes") is not None:
            cmd += ["--recency-decay-minutes", str(eff["recency_decay_minutes"])]
        if eff.get("category_cooldown") is not None:
            cmd += ["--category-cooldown", str(eff["category_cooldown"])]
        return cmd

    def _run_process(self, handle: RunHandle, trigger: str, params: dict, label: str) -> None:
        """Thread body: spawn the pipeline, capture logs, finalize the run."""
        execution_id = handle.execution_id
        eff = effective_params(params)
        cmd = self._build_command(execution_id, eff)

        env = os.environ.copy()
        env["GITHUB_RUN_ID"] = label          # slices + run doc carry the label
        env["LOG_LEVEL"] = eff.get("log_level") or "INFO"
        env["PYTHONUNBUFFERED"] = "1"

        self._append_logs(execution_id, [
            f"{ts()}  [worker] starting pipeline process ({trigger})",
            f"{ts()}  [worker] command: {' '.join(cmd[1:])}",
        ])
        try:
            proc = subprocess.Popen(
                cmd, cwd=str(ROOT), env=env,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, errors="replace", start_new_session=True,
            )
        except Exception as exc:
            log.error("failed to spawn pipeline process for %s: %s", label, exc)
            self._append_logs(execution_id, [f"{ts()}  [worker] FAILED to start process: {exc}"])
            self._finalize(handle, returncode=None, error=f"failed to start pipeline process: {exc}",
                           forced_status="failed")
            return

        handle.proc = proc
        self.executions.update_one(
            {"_id": ObjectId(execution_id), "status": "starting"},
            {"$set": {"status": "running", "started_at": utcnow(),
                      "pid": proc.pid, "heartbeat_at": utcnow()}},
        )
        log.info("run %s started (pid %d)", label, proc.pid)

        # --- Capture stdout+stderr into MongoDB --------------------------------
        buffer: list[str] = []
        last_flush = time.monotonic()

        def flush() -> None:
            nonlocal buffer, last_flush
            if buffer:
                self._append_logs(execution_id, buffer)
                buffer = []
            last_flush = time.monotonic()

        assert proc.stdout is not None
        for raw in proc.stdout:
            line = raw.rstrip("\r\n")
            if len(line) > MAX_LINE_CHARS:
                line = line[: MAX_LINE_CHARS - 3] + "..."
            buffer.append(line)
            if len(buffer) >= FLUSH_MAX_LINES or (time.monotonic() - last_flush) >= FLUSH_INTERVAL_S:
                flush()
        flush()

        returncode = proc.wait()
        self._finalize(handle, returncode=returncode)

    def _finalize(self, handle: RunHandle, *, returncode: int | None,
                  error: str | None = None, forced_status: str | None = None) -> None:
        """Post-process exit: sync the execution doc status + final log lines."""
        execution_id = handle.execution_id
        oid = ObjectId(execution_id)
        now = utcnow()

        if returncode is not None:
            self._append_logs(execution_id, [
                f"{ts()}  [worker] pipeline process exited with code {returncode}",
            ])

        doc = self.executions.find_one({"_id": oid}, {"status": 1, "cancel_requested": 1})
        status = (doc or {}).get("status")
        updates: dict[str, Any] = {"$set": {}, "$unset": {"pid": ""}}

        if status in FINAL_STATUSES:
            pass  # pipeline marked itself (normal path / canceled by signal)
        elif forced_status:
            updates["$set"]["status"] = forced_status
            updates["$set"]["completed_at"] = now
            if error:
                updates["$set"]["error_message"] = error[:4000]
        elif handle.cancel_requested:
            updates["$set"]["status"] = "canceled"
            updates["$set"]["completed_at"] = now
            updates["$set"]["error_message"] = "canceled by operator"
            self._append_logs(execution_id, [f"{ts()}  [worker] run canceled by operator"])
        elif handle.timed_out:
            updates["$set"]["status"] = "failed"
            updates["$set"]["completed_at"] = now
            updates["$set"]["error_message"] = f"run timed out after {self.max_run_seconds}s"
            self._append_logs(execution_id, [
                f"{ts()}  [worker] run exceeded the {self.max_run_seconds}s timeout — terminated",
            ])
        elif status in ("queued", "starting", "running"):
            # Process died without the pipeline marking itself (crash/kill).
            updates["$set"]["status"] = "failed"
            updates["$set"]["completed_at"] = now
            updates["$set"]["error_message"] = (
                error or f"pipeline process exited unexpectedly with code {returncode}"
            )[:4000]

        updates["$set"]["cancel_requested"] = False
        updates["$set"]["heartbeat_at"] = now
        self.executions.update_one({"_id": oid}, updates)
        log.info("run %s finalized (status=%s)", handle.label,
                 updates["$set"].get("status") or status)

    # --- Cancel / timeout handling ------------------------------------------------

    def _handle_cancels(self) -> None:
        # Queued + cancel_requested: never started — cancel directly.
        for doc in self.executions.find({"status": "queued", "cancel_requested": True}):
            self._cancel_execution(str(doc["_id"]), "canceled before start")
        # Finished runs with a stray cancel flag: just clear it.
        self.executions.update_many(
            {"cancel_requested": True, "status": {"$in": list(FINAL_STATUSES)}},
            {"$set": {"cancel_requested": False}},
        )
        # Running + cancel_requested: terminate the process group.
        for handle in list(self._handles.values()):
            if handle.proc is None or handle.terminate_requested:
                continue
            doc = self.executions.find_one(
                {"_id": ObjectId(handle.execution_id)}, {"cancel_requested": 1},
            )
            if doc and doc.get("cancel_requested"):
                handle.terminate_requested = True
                handle.cancel_requested = True
                self._append_logs(handle.execution_id, [
                    f"{ts()}  [worker] cancel requested — sending SIGTERM to the pipeline",
                ])
                self._terminate(handle)

    def _check_timeouts(self) -> None:
        for handle in list(self._handles.values()):
            if handle.proc is None or handle.terminate_requested:
                continue
            if time.monotonic() - handle.started_monotonic > self.max_run_seconds:
                handle.terminate_requested = True
                handle.timed_out = True
                self._append_logs(handle.execution_id, [
                    f"{ts()}  [worker] run exceeded the {self.max_run_seconds}s timeout — terminating",
                ])
                self._terminate(handle)
            # SIGKILL escalation for stubborn processes.
            if (handle.terminate_requested and handle.terminated_at is not None
                    and handle.proc.poll() is None
                    and time.monotonic() - handle.terminated_at > SIGKILL_GRACE_SECONDS):
                self._send_signal(handle, signal.SIGKILL, escalate=False)

    def _cancel_execution(self, execution_id: str, reason: str) -> None:
        self.executions.update_one(
            {"_id": ObjectId(execution_id), "status": {"$in": ["queued", "starting"]}},
            {"$set": {"status": "canceled", "completed_at": utcnow(),
                      "cancel_requested": False, "error_message": reason}},
        )
        self._append_logs(execution_id, [f"{ts()}  [worker] {reason}"])

    def _terminate(self, handle: RunHandle) -> None:
        handle.terminated_at = time.monotonic()
        self._send_signal(handle, signal.SIGTERM)

    def _send_signal(self, handle: RunHandle, sig: int, escalate: bool = True) -> None:
        proc = handle.proc
        if proc is None or proc.poll() is not None:
            return
        try:
            # start_new_session=True → the pipeline + its ffmpeg children share
            # one process group, so killpg reaches them all.
            os.killpg(os.getpgid(proc.pid), sig)
        except ProcessLookupError:
            pass
        except Exception:
            log.exception("failed to signal run %s", handle.label)
            try:
                proc.send_signal(sig)
            except Exception:
                pass

    # --- Housekeeping -----------------------------------------------------------

    def _reap(self) -> None:
        for execution_id, handle in list(self._handles.items()):
            if handle.thread is not None and not handle.thread.is_alive():
                del self._handles[execution_id]

    def _append_logs(self, execution_id: str, lines: list[str]) -> None:
        """Append log lines to execution_logs (upsert, capped to last N)."""
        if not lines:
            return
        try:
            oid = ObjectId(execution_id)
        except Exception:
            return
        now = utcnow()
        try:
            self.logs.update_one(
                {"_id": oid},
                {
                    "$push": {"lines": {"$each": list(lines), "$slice": -MAX_LOG_LINES}},
                    "$inc": {"line_count": len(lines)},
                    "$set": {"execution_id": oid, "updated_at": now},
                    "$setOnInsert": {"created_at": now, "truncated": False},
                },
                upsert=True,
            )
            doc = self.logs.find_one({"_id": oid}, {"line_count": 1, "truncated": 1})
            if doc and doc.get("line_count", 0) >= MAX_LOG_LINES and not doc.get("truncated"):
                self.logs.update_one({"_id": oid}, {"$set": {
                    "truncated": True,
                    "note": f"only the last {MAX_LOG_LINES} lines are kept",
                }})
        except Exception:
            log.exception("failed to append logs for %s", execution_id)

    # --- Shutdown ------------------------------------------------------------------

    def _handle_signal(self, signum: int, _frame: Any) -> None:
        sig_name = signal.Signals(signum).name
        log.warning("received %s — shutting down scheduler worker", sig_name)
        self._stop.set()

    def _shutdown_gracefully(self) -> None:
        log.warning("shutdown: terminating %d active run(s)", len(self._handles))
        for handle in self._handles.values():
            if handle.proc is not None and handle.proc.poll() is None:
                handle.terminate_requested = True
                self._terminate(handle)
                self._append_logs(handle.execution_id, [
                    f"{ts()}  [worker] worker shutting down — sending SIGTERM to the pipeline",
                ])
        deadline = time.monotonic() + SIGKILL_GRACE_SECONDS + 5
        for handle in self._handles.values():
            if handle.thread is None:
                continue
            handle.thread.join(max(0.1, deadline - time.monotonic()))
        # Anything still running (SIGKILLed pipeline, no finalize) gets marked.
        for handle in self._handles.values():
            doc = self.executions.find_one(
                {"_id": ObjectId(handle.execution_id)}, {"status": 1},
            )
            if doc and doc.get("status") in ("queued", "starting", "running"):
                self.executions.update_one(
                    {"_id": ObjectId(handle.execution_id)},
                    {"$set": {"status": "canceled", "completed_at": utcnow(),
                              "error_message": "worker shut down while the run was active"}},
                )
        self._heartbeat()
        # Buffer publishing lane: cancel live posts, release video claims.
        try:
            self.poster.shutdown()
        except Exception:
            log.exception("poster shutdown failed")
        log.info("scheduler worker stopped")


def _naive(dt: Any) -> datetime | None:
    """Normalize a datetime from Mongo to naive UTC (or None)."""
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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="qvg-scheduler-worker")
    parser.add_argument("--once", action="store_true",
                        help="run a single tick and exit (smoke test)")
    parser.add_argument("--recover-only", action="store_true",
                        help="only run the stale-run recovery pass and exit")
    args = parser.parse_args(argv)

    db = get_db()
    worker = SchedulerWorker(db)
    if args.recover_only:
        worker._recover_stale_runs()
        worker.poster.recover_stale()
        return 0
    if args.once:
        worker.tick()
        return 0
    worker.run_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
