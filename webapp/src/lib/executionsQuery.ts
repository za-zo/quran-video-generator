/**
 * Shared query builder for the executions list — used by
 * GET /api/executions, GET /api/executions/live (SSE) and the
 * /executions page so the three always agree on filter semantics.
 *
 * Supported URL params:
 *   status   all | queued | running | success | failed | partial | canceled
 *            | skipped ("running" also matches "starting")
 *   trigger  all | auto | manual | github ("github" = legacy runs
 *            without a trigger field, i.e. triggered by GitHub Actions)
 *   kind     all | pipeline | post ("pipeline" = video production runs,
 *            including legacy docs without a kind field; "post" = Buffer
 *            publishing runs)
 *   from     ISO date — created_at >= from
 *   to       ISO date — created_at <= to
 *   q        free-text search on run_label / github_run_id (regex-escaped)
 *   sort     created | status | trigger | slices | success | failed | run
 *   dir      asc | desc
 *   page     1-based page number
 *   pageSize 12 | 20 | 50 | 100
 */

import type { Db } from "mongodb";
import { stringifyIds, type SchedulerConfigRaw } from "./types";

export const DEFAULT_PAGE_SIZE = 20;
export const PAGE_SIZE_OPTIONS = [12, 20, 50, 100];

export const STATUS_FILTERS = [
  "queued",
  "starting",
  "running",
  "success",
  "failed",
  "partial",
  "canceled",
  "skipped",
] as const;

export type ExecutionsQueryInput = {
  status?: string | null;
  trigger?: string | null;
  kind?: string | null;
  from?: string | null;
  to?: string | null;
  q?: string | null;
  sort?: string | null;
  dir?: string | null;
  page?: string | null;
  pageSize?: string | null;
};

export function resolvePageSize(raw: string | null | undefined): number {
  const n = parseInt(raw ?? "", 10);
  return PAGE_SIZE_OPTIONS.includes(n) ? n : DEFAULT_PAGE_SIZE;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildExecutionFilter(params: ExecutionsQueryInput) {
  const and: Record<string, unknown>[] = [];

  if (params.status && (STATUS_FILTERS as readonly string[]).includes(params.status)) {
    and.push(
      params.status === "running"
        ? { status: { $in: ["running", "starting"] } }
        : { status: params.status },
    );
  }

  if (params.trigger === "auto" || params.trigger === "manual") {
    and.push({ trigger: params.trigger });
  } else if (params.trigger === "github") {
    // Legacy runs created by GitHub Actions have no trigger field.
    and.push({
      $or: [{ trigger: { $exists: false } }, { trigger: null }, { trigger: "github" }],
    });
  }

  // Kind filter: "post" = Buffer publishing runs (kind: "post");
  // "pipeline" = video production runs (docs without a kind field are
  // legacy pipeline runs).
  if (params.kind === "post") {
    and.push({ kind: "post" });
  } else if (params.kind === "pipeline") {
    and.push({ kind: { $ne: "post" } });
  }

  const timeRange: Record<string, unknown> = {};
  const from = params.from ? new Date(params.from) : null;
  const to = params.to ? new Date(params.to) : null;
  if (from && !isNaN(from.getTime())) timeRange.$gte = from;
  if (to && !isNaN(to.getTime())) timeRange.$lte = to;
  if (timeRange.$gte !== undefined || timeRange.$lte !== undefined) {
    and.push({ created_at: timeRange });
  }

  const q = (params.q ?? "").trim();
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    and.push({ $or: [{ run_label: rx }, { github_run_id: rx }] });
  }

  return and.length ? { $and: and } : {};
}

export function buildExecutionSort(
  sort: string | null | undefined,
  dir: string | null | undefined,
): Record<string, 1 | -1> {
  const d: 1 | -1 = dir === "asc" ? 1 : -1;
  switch (sort) {
    case "status":
      return { status: d, _id: 1 };
    case "trigger":
      return { trigger: d, created_at: d };
    case "slices":
      return { total_slices: d, _id: 1 };
    case "success":
      return { success_count: d, _id: 1 };
    case "failed":
      return { failed_count: d, _id: 1 };
    case "run":
      return { run_label: d, github_run_id: d, _id: 1 };
    case "created":
    default:
      return { created_at: d, _id: 1 };
  }
}

/** Execute one page of the executions query + the surrounding live counts. */
export async function fetchExecutionsPage(db: Db, params: ExecutionsQueryInput) {
  const match = buildExecutionFilter(params);
  const pageSize = resolvePageSize(params.pageSize);
  const totalPagesRaw = parseInt(params.page ?? "1", 10);
  const total = await db.collection("executions").countDocuments(match);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, isNaN(totalPagesRaw) ? 1 : totalPagesRaw), totalPages);

  const docs = await db
    .collection("executions")
    .find(match)
    .sort(buildExecutionSort(params.sort, params.dir))
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .toArray();

  const [running, queued] = await Promise.all([
    db.collection("executions").countDocuments({ status: { $in: ["running", "starting"] } }),
    db.collection("executions").countDocuments({ status: "queued" }),
  ]);

  return {
    runs: docs.map((d) => stringifyIds(d)),
    total,
    totalPages,
    page,
    pageSize,
    counts: { running, queued },
  };
}

/** Lightweight auto-post summary included in list payloads (next post chip). */
export async function fetchAutoPostSummary(db: Db) {
  const cfg = await db
    .collection<SchedulerConfigRaw>("autopost_config")
    .findOne({ _id: "global" });
  const enabled = Boolean(cfg?.enabled);
  const lastHeartbeat = cfg?.last_heartbeat_at
    ? new Date(cfg.last_heartbeat_at as any)
    : null;
  const workerOnline =
    !!lastHeartbeat && Date.now() - lastHeartbeat.getTime() < 30_000;
  const nextPostAt = cfg?.next_post_at
    ? new Date(cfg.next_post_at as any).toISOString()
    : null;
  const [runningCount, queuedCount] = await Promise.all([
    db
      .collection("executions")
      .countDocuments({ kind: "post", status: { $in: ["running", "starting"] } }),
    db.collection("executions").countDocuments({ kind: "post", status: "queued" }),
  ]);
  return {
    enabled,
    nextPostAt,
    workerOnline,
    runningCount,
    queuedCount,
  };
}

/** Lightweight scheduler summary included in list payloads (next run chip). */
export async function fetchAutoRunSummary(db: Db) {
  const cfg = await db
    .collection<SchedulerConfigRaw>("scheduler_config")
    .findOne({ _id: "global" });
  const enabled = Boolean(cfg?.enabled);
  const lastHeartbeat = cfg?.last_heartbeat_at ? new Date(cfg.last_heartbeat_at as any) : null;
  const workerOnline =
    !!lastHeartbeat && Date.now() - lastHeartbeat.getTime() < 30_000;
  const nextRunAt = cfg?.next_run_at ? new Date(cfg.next_run_at as any).toISOString() : null;
  const [runningCount, queuedCount] = await Promise.all([
    db.collection("executions").countDocuments({ status: { $in: ["running", "starting"] } }),
    db.collection("executions").countDocuments({ status: "queued" }),
  ]);
  return {
    enabled,
    nextRunAt,
    workerOnline,
    runningCount,
    queuedCount,
  };
}
