/**
 * GET /api/auto-run/config — read the scheduler settings + computed status.
 * PUT /api/auto-run/config — save the scheduler settings.
 *
 * Settings live in the single `scheduler_config` doc (_id "global"); the
 * background worker (worker/scheduler.py) polls it every few seconds, so
 * changes take effect without restarting anything.
 *
 * PUT semantics for next_run_at (kept predictable for the operator):
 *   enabled=false                      -> next_run_at = null (paused)
 *   enabled=true, freshly enabled      -> next_run_at = now + interval
 *   enabled=true, interval changed     -> next_run_at = now + interval
 *   otherwise                          -> next_run_at kept as-is
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import {
  stringifyIds,
  DEFAULT_RUN_PARAMS,
  type RunParams,
  type SchedulerConfigRaw,
} from "@/lib/types";
import { normalizeRunParams } from "@/lib/params";

const CONFIG_ID = "global";
const MAX_INTERVAL_MINUTES = 1440; // 24h
const MAX_CONCURRENT_RUNS = 10;

function minutesLabel(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} h` : `${h} h ${m.toString().padStart(2, "0")}`;
}

async function readConfigDoc(db: Awaited<ReturnType<typeof getDb>>): Promise<SchedulerConfigRaw> {
  const col = db.collection<SchedulerConfigRaw>("scheduler_config");
  const existing = await col.findOne({ _id: CONFIG_ID });
  if (existing) return existing;
  const fresh = {
    _id: CONFIG_ID,
    enabled: false,
    interval_minutes: 60,
    max_concurrent_runs: 1,
    params: { ...DEFAULT_RUN_PARAMS },
    next_run_at: null,
    last_auto_run_at: null,
    last_auto_run_id: null,
    updated_at: new Date(),
    last_heartbeat_at: null,
  };
  await col.insertOne(fresh);
  return fresh;
}

async function buildStatus(db: Awaited<ReturnType<typeof getDb>>) {
  const doc = await readConfigDoc(db);
  const [running, queued] = await Promise.all([
    db.collection("executions").countDocuments({ status: { $in: ["running", "starting"] } }),
    db.collection("executions").countDocuments({ status: "queued" }),
  ]);
  const lastHeartbeat = doc.last_heartbeat_at ? new Date(doc.last_heartbeat_at as any) : null;
  const workerOnline = !!lastHeartbeat && Date.now() - lastHeartbeat.getTime() < 30_000;
  return {
    ...stringifyIds(doc),
    // Merge in defaults for any field added after the doc was first saved.
    enabled: Boolean(doc.enabled),
    interval_minutes: Number(doc.interval_minutes ?? 60),
    max_concurrent_runs: Number(doc.max_concurrent_runs ?? 1),
    params: { ...DEFAULT_RUN_PARAMS, ...(doc.params ?? {}) } as RunParams,
    next_run_at: doc.next_run_at ?? null,
    worker_online: workerOnline,
    running_count: running,
    queued_count: queued,
    server_now: new Date().toISOString(),
  };
}

export async function GET() {
  try {
    const db = await getDb();
    return NextResponse.json(await buildStatus(db));
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to read config" },
      { status: 500 },
    );
  }
}

export async function PUT(req: NextRequest) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const fieldErrors: Record<string, string> = {};

  const enabled = body?.enabled === true;

  let interval = parseInt(String(body?.interval_minutes ?? 60), 10);
  if (isNaN(interval) || interval < 1 || interval > MAX_INTERVAL_MINUTES) {
    fieldErrors.interval_minutes =
      `interval must be between 1 and ${MAX_INTERVAL_MINUTES} minutes`;
    interval = 60;
  }

  let maxConcurrent = parseInt(String(body?.max_concurrent_runs ?? 1), 10);
  if (isNaN(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > MAX_CONCURRENT_RUNS) {
    fieldErrors.max_concurrent_runs =
      `max concurrent runs must be between 1 and ${MAX_CONCURRENT_RUNS}`;
    maxConcurrent = 1;
  }

  const [params, paramErrors] = normalizeRunParams(body?.params);
  for (const e of paramErrors) fieldErrors[`params.${e.field}`] = e.message;

  if (Object.keys(fieldErrors).length > 0) {
    return NextResponse.json(
      { error: "validation failed", fieldErrors },
      { status: 400 },
    );
  }

  try {
    const db = await getDb();
    const previous = await readConfigDoc(db);

    // next_run_at recompute rules (see header comment).
    const now = new Date();
    let nextRunAt: Date | null = null;
    if (enabled) {
      const wasDisabled = !previous?.enabled;
      const intervalChanged =
        Number(previous?.interval_minutes ?? 60) !== interval;
      const hasExisting = !!previous?.next_run_at;
      if (wasDisabled || intervalChanged || !hasExisting) {
        nextRunAt = new Date(now.getTime() + interval * 60_000);
      } else {
        nextRunAt = (previous!.next_run_at as Date) ?? null;
      }
    }

    await db.collection<SchedulerConfigRaw>("scheduler_config").updateOne(
      { _id: CONFIG_ID },
      {
        $set: {
          enabled,
          interval_minutes: interval,
          max_concurrent_runs: maxConcurrent,
          params,
          next_run_at: nextRunAt,
          updated_at: now,
          updated_by: "webapp",
        },
      },
    );

    const status = await buildStatus(db);
    return NextResponse.json({
      ...status,
      message: enabled
        ? `Auto production ON — next run in ${minutesLabel(interval)}`
        : "Auto production OFF — scheduled runs paused",
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to save config" },
      { status: 500 },
    );
  }
}
