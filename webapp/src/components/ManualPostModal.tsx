"use client";

/**
 * ManualPostModal — "Post now" dialog for the Buffer publishing lane.
 *
 * Fields are pre-filled with the auto-post config defaults (the same
 * values every scheduled post uses). Empty caption = use the global
 * config caption; platform / mode "config" = use the config value.
 *
 * On success the modal closes and the caller opens the live logs popup,
 * where the new post execution pops in (SSE) as the worker picks it up.
 */

import { useEffect, useState } from "react";
import type { AutoPostStatus, PlatformTarget, PostMode } from "@/lib/types";

const PLATFORM_OPTIONS: { label: string; value: string }[] = [
  { label: "Config default", value: "" },
  { label: "Random (least-posted platform)", value: "random" },
  { label: "TikTok", value: "tiktok" },
  { label: "Instagram", value: "instagram" },
  { label: "Facebook", value: "facebook" },
];

const MODE_OPTIONS: { label: string; value: string }[] = [
  { label: "Config default", value: "" },
  { label: "Publish now", value: "now" },
  { label: "Add to Buffer queue", value: "queue" },
  { label: "Save as draft", value: "draft" },
];

export function ManualPostModal({
  open,
  onClose,
  config,
  onTriggered,
}: {
  open: boolean;
  onClose: () => void;
  /** Auto-post config (pre-fill). Null = defaults. */
  config: AutoPostStatus | null;
  onTriggered: (executionId: string) => void;
}) {
  const [platform, setPlatform] = useState("");
  const [caption, setCaption] = useState("");
  const [postMode, setPostMode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setPlatform("");
      setPostMode("");
      setCaption("");
      setError(null);
    }
  }, [open]);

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
      const body: Record<string, unknown> = {};
      if (platform) body.platform = platform;
      if (postMode) body.post_mode = postMode;
      // caption: always send — empty string means "use the config caption"
      body.caption = caption.trim();

      const res = await fetch("/api/auto-post/run-now", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        const fe = data?.fieldErrors;
        setError(
          fe && typeof fe === "object" && Object.keys(fe).length
            ? Object.entries(fe)
                .map(([k, v]) => `${k}: ${v}`)
                .join(" · ")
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
            <div className="eyebrow mb-2">MANUAL POST</div>
            <h2 className="font-serif text-3xl">Publish a video now</h2>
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
          The worker picks a random unposted, non-bad video, uploads it to
          Buffer and creates the post. Empty caption = the global caption in
          the settings.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2 mb-6">
          <div>
            <label className="block eyebrow mb-3">PLATFORM</label>
            <select
              className="field-input"
              value={platform}
              onChange={(e) => setPlatform(e.target.value)}
              disabled={submitting}
            >
              {PLATFORM_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                  {o.value === "" && config?.platform_target
                    ? ` (${config.platform_target})`
                    : ""}
                </option>
              ))}
            </select>
            <p className="text-2xs text-mute mt-2">
              config default: {config?.platform_target ?? "random"}
            </p>
          </div>
          <div>
            <label className="block eyebrow mb-3">SCHEDULING</label>
            <select
              className="field-input"
              value={postMode}
              onChange={(e) => setPostMode(e.target.value)}
              disabled={submitting}
            >
              {MODE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                  {o.value === "" && config?.post_mode ? ` (${config.post_mode})` : ""}
                </option>
              ))}
            </select>
            <p className="text-2xs text-mute mt-2">
              config default: {config?.post_mode ?? "now"}
            </p>
          </div>
        </div>

        <div className="mb-2">
          <label className="block eyebrow mb-3">CAPTION</label>
          <textarea
            className="field-input min-h-[96px] resize-y"
            placeholder={
              config?.caption
                ? `global caption: ${config.caption.slice(0, 80)}${config.caption.length > 80 ? "…" : ""}`
                : "no global caption configured — this post will have none"
            }
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            disabled={submitting}
            maxLength={2200}
          />
          <p className="text-2xs text-mute mt-2">
            empty = use the global caption · placeholders:{" "}
            <span className="num">{"{{audio_name}}"}</span>{" "}
            <span className="num">{"{{video_url}}"}</span>
          </p>
        </div>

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
            {submitting ? "Starting…" : "Post now"}
          </button>
        </div>
      </div>
    </div>
  );
}
