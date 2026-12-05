/**
 * Shared helpers for run params (audio_count, clips_per_audio, …).
 *
 * These mirror `effective_params()` in worker/scheduler.py — the same
 * semantics as the old GitHub Actions `workflow_dispatch` inputs: a null /
 * empty value means "use the pipeline's config.yaml default", and the
 * smoke-test toggle overrides the per-audio knobs.
 */

import {
  DEFAULT_RUN_PARAMS,
  type RunParams,
} from "./types";

export const LOG_LEVELS = ["INFO", "DEBUG", "WARNING", "ERROR"] as const;

type ValidationError = { field: string; message: string };

function toIntOrNull(
  raw: unknown,
  field: string,
  errors: ValidationError[],
  opts: { min?: number; allowZero?: boolean } = {},
): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : parseInt(String(raw), 10);
  if (isNaN(n)) {
    errors.push({ field, message: "must be a number" });
    return null;
  }
  const min = opts.min ?? 1;
  if (n < min && !(opts.allowZero && n === 0)) {
    errors.push({ field, message: `must be ≥ ${min}` });
    return null;
  }
  return n;
}

/**
 * Validate + normalize raw params (from the browser or an API client).
 * Returns `[effectiveParams, errors]`. Invalid fields fall back to the
 * defaults instead of failing the whole request.
 */
export function normalizeRunParams(raw: unknown): [RunParams, ValidationError[]] {
  const errors: ValidationError[] = [];
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  const audio_count = toIntOrNull(src.audio_count, "audio_count", errors, { min: 1 }) ?? 1;
  const clips_per_audio = toIntOrNull(src.clips_per_audio, "clips_per_audio", errors, { min: 1 });
  const clip_duration = toIntOrNull(src.clip_duration, "clip_duration", errors, { min: 1 });
  const recency_decay_minutes = toIntOrNull(
    src.recency_decay_minutes,
    "recency_decay_minutes",
    errors,
    { min: 1 },
  );
  const category_cooldown = toIntOrNull(
    src.category_cooldown,
    "category_cooldown",
    errors,
    { min: 0, allowZero: true },
  );

  const rawLevel = String(src.log_level ?? "INFO").toUpperCase();
  const log_level = (LOG_LEVELS as readonly string[]).includes(rawLevel)
    ? (rawLevel as RunParams["log_level"])
    : "INFO";
  if (src.log_level != null && src.log_level !== "" && rawLevel !== log_level) {
    errors.push({ field: "log_level", message: "invalid log level" });
  }

  const smoke_test = src.smoke_test === true || src.smoke_test === "true";

  let params: RunParams = {
    audio_count,
    clips_per_audio,
    clip_duration,
    recency_decay_minutes,
    category_cooldown,
    log_level,
    smoke_test,
  };

  if (smoke_test) {
    params = {
      ...params,
      audio_count: 1,
      clips_per_audio: 1,
      clip_duration: 15,
      recency_decay_minutes: 1,
    };
  }
  return [params, errors];
}

export { DEFAULT_RUN_PARAMS };
