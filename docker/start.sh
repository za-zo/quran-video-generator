#!/usr/bin/env bash
# =============================================================================
# Container entrypoint — starts both processes and forwards signals.
#
#   * webapp  : node webapp/server.js (Next.js standalone, port $PORT)
#   * worker  : python worker/scheduler.py (background auto-production)
#
# Set QVG_WORKER_ENABLED=0 to run the webapp only (e.g. if you later split
# the worker into its own service). The worker is the component that reads
# the /auto-run settings from MongoDB and executes the pipeline, so do not
# disable it on your main deployment.
#
# On SIGTERM/SIGINT both children receive the signal:
#   - Next.js exits;
#   - the worker forwards SIGTERM to each running pipeline process group,
#     and the pipeline marks the run + its pending slices as canceled
#     (graceful stop, no lost bookkeeping).
# Queued runs stay queued and start on the next boot.
# =============================================================================
set -u

cd /app

PIDS=()

start_worker() {
  if [ "${QVG_WORKER_ENABLED:-1}" = "0" ]; then
    echo "[start.sh] QVG_WORKER_ENABLED=0 — background worker disabled"
    return 0
  fi
  echo "[start.sh] starting scheduler worker…"
  python worker/scheduler.py &
  PIDS+=($!)
}

start_web() {
  echo "[start.sh] starting webapp on port ${PORT:-3000}…"
  node webapp/server.js &
  PIDS+=($!)
}

shutdown() {
  echo "[start.sh] SIGTERM received — stopping ${#PIDS[@]} process(es)"
  for pid in "${PIDS[@]:-}"; do
    [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null || true
  done
}
trap shutdown TERM INT

start_worker
start_web

# Wait for any child to exit; if one dies, stop the other too.
wait -n
EXIT_CODE=$?
echo "[start.sh] a child exited (code $EXIT_CODE) — shutting down"
shutdown
wait
exit $EXIT_CODE
