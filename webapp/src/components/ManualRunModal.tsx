"use client";

/**
 * ManualRunModal — "Run now" dialog.
 *
 * Params are pre-filled with the auto-run config defaults (the same
 * values every scheduled execution uses). Non-empty fields are sent as
 * per-run overrides; emptied fields inherit the config value.
 *
 * On success the modal closes and the caller navigates to /executions,
 * where the new run pops in live (SSE) as the worker picks it up.
 */

import { useEffect, useState } from "react";
import { RunParamsForm, valueFromParams, type RunParamsFormValue } from "./RunParamsForm";
import type { RunParams } from "@/lib/types";

export function ManualRunModal({
  open,
  onClose,
  defaults,
  onTriggered,
}: {
  open: boolean;
  onClose: () => void;
  /** Auto-run config params (pre-fill). Null = pipeline defaults. */
  defaults: RunParams | null | undefined;
  onTriggered: (executionId: string) => void;
}) {
  const [value, setValue] = useState<RunParamsFormValue>(() =>
    valueFromParams(defaults ?? {}),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setValue(valueFromParams(defaults ?? {}));
      setError(null);
    }
  }, [open, defaults]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  async function submit() {
    setSubmitting(true);
    setError(null);
    try {
      // Only send explicitly set fields — empty ones inherit the config.
      const params: Record<string, unknown> = {};
      if (value.audio_count !== "") params.audio_count = parseInt(value.audio_count, 10);
      if (value.clips_per_audio !== "") params.clips_per_audio = parseInt(value.clips_per_audio, 10);
      if (value.clip_duration !== "") params.clip_duration = parseInt(value.clip_duration, 10);
      if (value.recency_decay_minutes !== "")
        params.recency_decay_minutes = parseInt(value.recency_decay_minutes, 10);
      if (value.category_cooldown !== "")
        params.category_cooldown = parseInt(value.category_cooldown, 10);
      if (value.log_level) params.log_level = value.log_level;
      if (value.smoke_test) params.smoke_test = true;

      const res = await fetch("/api/executions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ params }),
      });
      const data = await res.json();
      if (!res.ok) {
        const fe = data?.fieldErrors;
        setError(
          fe && Array.isArray(fe) && fe.length
            ? `${fe[0].field}: ${fe[0].message}`
            : data?.error ?? `request failed (${res.status})`,
        );
        return;
      }
      onTriggered(data.execution._id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "network error");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-ink/30 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-paper hairline-all p-8 max-w-2xl w-full shadow-lg max-h-[90vh] overflow-y-auto scroll-archive"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-baseline justify-between mb-2">
          <div>
            <div className="eyebrow mb-2">MANUAL RUN</div>
            <h2 className="font-serif text-3xl">Run the pipeline now</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-mute hover:text-ink transition-colors font-mono text-sm"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <p className="text-sm text-mute mb-8">
          Fields are pre-filled with the auto-run defaults. Empty a field to
          inherit the configured value; change it for this run only.
        </p>

        <RunParamsForm
          value={value}
          onChange={setValue}
          disabled={submitting}
          emptyHint="inherits config"
        />

        <div className="min-h-[1.5rem] mt-2">
          {error && (
            <p className="text-2xs text-failed font-mono flex items-start gap-1.5">
              <span className="inline-block w-1 h-1 rounded-full bg-failed mt-1.5 shrink-0" aria-hidden />
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-3 hairline-t pt-6 mt-4">
          <button type="button" className="btn-ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button type="button" className="btn-primary" onClick={submit} disabled={submitting}>
            {submitting ? "Starting…" : "Start run"}
          </button>
        </div>
      </div>
    </div>
  );
}
