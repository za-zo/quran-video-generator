/**
 * GET  /api/executions — paginated, filterable list of execution runs.
 * POST /api/executions — trigger a manual run (queued immediately).
 *
 * GET query params (see lib/executionsQuery.ts for the full contract):
 *   status, trigger, from, to, q, sort, dir, page, pageSize
 *
 * POST body: { params?: { audio_count?, clips_per_audio?, clip_duration?,
 *          recency_decay_minutes?, category_cooldown?, log_level?,
 *          smoke_test? } }
 * Omitted/empty params fall back to the auto-run config defaults, which
 * themselves default to the pipeline's config.yaml values — exactly the
 * semantics of the old GitHub Actions workflow inputs.
 *
 * The POST inserts an execution doc with status "queued" + its log doc;
 * the background worker picks it up within a few seconds (it polls
 * MongoDB) and starts the pipeline subprocess. If the worker is offline
 * the run stays queued and executes as soon as it comes back.
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongo";
import {
  stringifyIds,
  DEFAULT_RUN_PARAMS,
  type RunParams,
  type SchedulerConfigRaw,
} from "@/lib/types";
import { normalizeRunParams } from "@/lib/params";
import {
  fetchExecutionsPage,
  fetchAutoRunSummary,
  fetchAutoPostSummary,
  type ExecutionsQueryInput,
} from "@/lib/executionsQuery";

function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function randSuffix(): string {
  return Math.random().toString(16).slice(2, 6);
}

export async function GET(req: NextRequest) {
  try {
    const db = await getDb();
    const sp = req.nextUrl.searchParams;
    const query: ExecutionsQueryInput = {
      status: sp.get("status"),
      trigger: sp.get("trigger"),
      kind: sp.get("kind"),
      from: sp.get("from"),
      to: sp.get("to"),
      q: sp.get("q"),
      sort: sp.get("sort"),
      dir: sp.get("dir"),
      page: sp.get("page"),
      pageSize: sp.get("pageSize"),
    };
    const pageData = await fetchExecutionsPage(db, query);
    const [autoRun, autoPost] = await Promise.all([
      fetchAutoRunSummary(db),
      fetchAutoPostSummary(db),
    ]);
    return NextResponse.json({ ...pageData, autoRun, autoPost });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to list executions" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  try {
    const db = await getDb();

    // Params: explicit body params, falling back to the auto-run config
    // defaults (which fall back to the pipeline defaults).
    const cfg = await db
      .collection<SchedulerConfigRaw>("scheduler_config")
      .findOne({ _id: "global" });
    const cfgParams: Partial<RunParams> = cfg?.params ?? {};
    const merged = {
      ...DEFAULT_RUN_PARAMS,
      ...cfgParams,
      ...(body?.params ?? {}),
    };
    const [params, errors] = normalizeRunParams(merged);
    if (errors.length > 0) {
      return NextResponse.json(
        { error: "validation failed", fieldErrors: errors },
        { status: 400 },
      );
    }

    const oid = new ObjectId();
    const now = new Date();
    const label = `manual-${nowStamp()}-${randSuffix()}`;

    const doc = {
      _id: oid,
      status: "queued" as const,
      trigger: "manual" as const,
      run_label: label,
      github_run_id: label,
      params,
      created_at: now,
      started_at: null,
      completed_at: null,
      success_count: 0,
      failed_count: 0,
      total_slices: 0,
      cancel_requested: false,
      pid: null,
      heartbeat_at: null,
    };
    await db.collection("executions").insertOne(doc);

    // Initial log doc so the popup has something to show immediately.
    const ts = now.toTimeString().slice(0, 8);
    await db.collection("execution_logs").insertOne({
      _id: oid,
      execution_id: oid,
      lines: [`${ts}  [webapp] manual run requested via the webapp`],
      line_count: 1,
      truncated: false,
      created_at: now,
      updated_at: now,
    });

    return NextResponse.json({ execution: stringifyIds(doc) }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to trigger run" },
      { status: 500 },
    );
  }
}
