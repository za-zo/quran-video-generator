/**
 * TypeScript types mirroring the MongoDB collections owned by the Python
 * pipeline (see src/database/repository.py).
 */

import type { ObjectId } from "mongodb";

export interface AudioDoc {
  _id: ObjectId | string;
  name: string;
  source_url: string;
  duration_seconds: number;
  usage_count: number;
  last_used_at: Date | null;
  created_at: Date;
}

export interface CategoryDoc {
  _id: ObjectId | string;
  name: string;
  usage_count: number;
  last_used_at: Date | null;
  created_at?: Date;
}

export interface VideoDoc {
  _id: ObjectId | string;
  category_id: ObjectId | string;
  name: string;
  source_url: string;
  duration_seconds: number;
  usage_count: number;
  last_used_at: Date | null;
  created_at: Date;
}

export interface ExecutionSlice {
  index: number;
  start_seconds: number;
  end_seconds: number;
  duration_seconds: number;
}

export interface ExecutionOutput {
  cloudinary_url: string;
  cloudinary_public_id: string;
  duration_seconds: number;
  width: number;
  height: number;
}

export type ExecutionRunStatus =
  | "queued"
  | "starting"
  | "running"
  | "success"
  | "failed"
  | "partial"
  | "canceled"
  | "skipped";
export type ExecutionSliceStatus = "pending" | "success" | "failed" | "canceled";
export type ExecutionTrigger = "auto" | "manual" | "github";

/** Live statuses (a run that hasn't reached a final state yet). */
export const LIVE_RUN_STATUSES = ["queued", "starting", "running"] as const;
export const FINAL_RUN_STATUSES = [
  "success",
  "failed",
  "partial",
  "canceled",
  "skipped",
] as const;

/** What a run is: a video-production pipeline run, or a Buffer post. */
export type ExecutionKind = "pipeline" | "post";

/** Platforms the auto-post worker can publish to (Buffer channels). */
export const SUPPORTED_PLATFORMS = ["tiktok", "instagram", "facebook"] as const;
export type Platform = (typeof SUPPORTED_PLATFORMS)[number];
export type PlatformTarget = "random" | Platform;
export const PLATFORM_TARGETS = ["random", ...SUPPORTED_PLATFORMS] as const;

/** How the Buffer post is scheduled: publish now / add to queue / draft. */
export type PostMode = "now" | "queue" | "draft";
export const POST_MODES = ["now", "queue", "draft"] as const;

/**
 * Run params as exposed on the auto-run config and echoed on every
 * execution. Mirrors the old GitHub Actions `workflow_dispatch` inputs:
 * `null` means "use the pipeline's config.yaml default".
 */
export interface RunParams {
  audio_count: number;
  clips_per_audio: number | null;
  clip_duration: number | null;
  recency_decay_minutes: number | null;
  category_cooldown: number | null;
  log_level: "INFO" | "DEBUG" | "WARNING" | "ERROR";
  smoke_test: boolean;
}

export const DEFAULT_RUN_PARAMS: RunParams = {
  audio_count: 1,
  clips_per_audio: null,
  clip_duration: null,
  recency_decay_minutes: null,
  category_cooldown: null,
  log_level: "INFO",
  smoke_test: false,
};

export interface ExecutionRunDoc {
  _id: string;
  status: ExecutionRunStatus;
  github_run_id: string;
  /** "auto" (scheduler) | "manual" (webapp) | "github" (legacy Actions runs). */
  trigger?: ExecutionTrigger | null;
  /** Human-friendly label shown in the UI (auto-20260106-143000 …). */
  run_label?: string | null;
  /** "pipeline" (video production) | "post" (Buffer publish) | null (legacy). */
  kind?: ExecutionKind | null;
  params?: RunParams | PostRunParams | null;
  created_at: Date | string;
  started_at?: Date | string | null;
  completed_at?: Date | string | null;
  success_count: number;
  failed_count: number;
  total_slices: number;
  error_message?: string | null;
  cancel_requested?: boolean;
  pid?: number | null;
  heartbeat_at?: Date | string | null;
  /** Post runs only: where the video was published. */
  posted_platform?: Platform | null;
  posted_in?: string | null;
  buffer_post_id?: string | null;
}

export interface ExecutionLogsDoc {
  _id: string;
  execution_id: string;
  lines: string[];
  line_count: number;
  truncated: boolean;
  note?: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/** Settings stored in the scheduler_config collection (single doc). */
export interface SchedulerConfigDoc {
  _id: "global";
  enabled: boolean;
  interval_minutes: number;
  max_concurrent_runs: number;
  params: RunParams;
  next_run_at: Date | string | null;
  last_auto_run_at?: Date | string | null;
  last_auto_run_id?: string | null;
  updated_at?: Date | string | null;
  last_heartbeat_at?: Date | string | null;
  worker_id?: string | null;
}

/**
 * Loose Mongo schema for the scheduler_config collection — its _id is the
 * string "global" (not an ObjectId), which the default driver typing
 * can't express.
 */
export type SchedulerConfigRaw = { _id: string; [key: string]: any };

/** Params carried by a post execution (kind: "post"). */
export interface PostRunParams {
  platform: PlatformTarget;
  caption: string;
  post_mode: PostMode;
}

export const DEFAULT_POST_PARAMS: PostRunParams = {
  platform: "random",
  caption: "",
  post_mode: "now",
};

/** Settings stored in the autopost_config collection (single doc). */
export interface AutoPostConfigDoc {
  _id: "global";
  enabled: boolean;
  interval_minutes: number;
  max_concurrent_posts: number;
  platform_target: PlatformTarget;
  caption: string;
  post_mode: PostMode;
  next_post_at: Date | string | null;
  last_auto_post_at?: Date | string | null;
  last_auto_post_id?: string | null;
  last_heartbeat_at?: Date | string | null;
  worker_id?: string | null;
  updated_at?: Date | string | null;
}

export type AutoPostConfigRaw = { _id: string; [key: string]: any };

/** Computed status returned by GET/PUT /api/auto-post/config. */
export interface AutoPostStatus extends AutoPostConfigDoc {
  /** Worker heartbeat fresh (< 30s) — poster lane is alive. */
  worker_online: boolean;
  running_count: number;
  queued_count: number;
  /** Successful slice outputs not yet posted/bad — the posting backlog. */
  unposted_count: number;
  /** A Buffer key is available (config doc or BUFFER_API_KEY env). */
  api_key_set: boolean;
  /** Masked preview of the effective key, e.g. "••••ab12". */
  api_key_masked: string | null;
  /** True when the effective key comes from the environment. */
  api_key_from_env: boolean;
  /** Server clock, so clients can render countdowns without clock skew. */
  server_now: string;
  message?: string;
}

/** Computed status returned by GET/PUT /api/auto-run/config. */
export interface AutoRunStatus extends SchedulerConfigDoc {
  /** Worker heartbeat fresh (< 30s) — scheduler daemon is alive. */
  worker_online: boolean;
  running_count: number;
  queued_count: number;
  /** Server clock, so clients can render countdowns without clock skew. */
  server_now: string;
}

/** Page payload returned by GET /api/executions and its live SSE stream. */
export interface ExecutionsPageData {
  runs: ExecutionRunDoc[];
  total: number;
  totalPages: number;
  page: number;
  pageSize: number;
  counts: { running: number; queued: number };
  autoRun: {
    enabled: boolean;
    nextRunAt: string | null;
    workerOnline: boolean;
    runningCount: number;
    queuedCount: number;
  };
  autoPost?: {
    enabled: boolean;
    nextPostAt: string | null;
    workerOnline: boolean;
    runningCount: number;
    queuedCount: number;
  };
}

export interface ExecutionSliceDoc {
  _id: string;
  execution_id: string;
  audio_id: string;
  status: ExecutionSliceStatus;
  error_message: string | null;
  slice: ExecutionSlice;
  selected_category_id: string | null;
  selected_video_ids: string[];
  output: ExecutionOutput | null;
  github_run_id: string;
  created_at: Date;
  completed_at: Date | null;
  /** Operator-curated: account name where the video was published. */
  posted_in?: string | null;
  /** Operator-curated: flag for unsatisfactory outputs. */
  bad_result?: boolean;
}

export interface DashboardStats {
  audios: number;
  categories: number;
  videos: number;
  executions_by_status: Record<string, number>;
  executions_total: number;
  most_used_audio: { id: string; name: string; usage_count: number } | null;
  least_used_audio: { id: string; name: string; usage_count: number } | null;
  most_used_category: { id: string; name: string; usage_count: number } | null;
  least_used_category: { id: string; name: string; usage_count: number } | null;
  latest_execution: {
    id: string;
    status: string;
    created_at: Date;
    audio_name: string;
  } | null;
}

export function stringifyIds<T>(doc: T): T {
  if (!doc || typeof doc !== "object") return doc;
  const out: any = Array.isArray(doc) ? [] : {};
  for (const [k, v] of Object.entries(doc as any)) {
    if (v && typeof v === "object" && "_bsontype" in v) {
      out[k] = v.toString();
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" && "_bsontype" in item
          ? item.toString()
          : stringifyIds(item),
      );
    } else if (v && typeof v === "object" && !(v instanceof Date)) {
      out[k] = stringifyIds(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
