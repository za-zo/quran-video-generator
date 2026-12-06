"use client";

/**
 * ManualPostModal — "Post now" dialog for the Buffer publishing lane.
 *
 * Fields are pre-filled with the auto-post config defaults:
 *   - platform: "config default", "random" (least-posted platform) or one
 *     of the channels CACHED from Buffer ("TikTok - Coran TikTok") — no
 *     API request is spent to fill this list;
 *   - caption: optional manual override. Empty = the config caption policy
 *     applies (random least-used / selected captions), resolved by the
 *     worker at post time.
 * The post is ALWAYS published directly on the page (Buffer shareNow).
 *
 * On success the modal closes and the caller opens the live logs popup,
 * where the new post execution pops in (SSE) as the worker picks it up.
 */

import { useEffect, useState } from "react";
import type { AutoPostStatus } from "@/lib/types";

export type ChannelOption = { id: string; label: string };

export function ManualPostModal({
  open,
  onClose,
  config,
  channels,
  onTriggered,
}: {
  open: boolean;
  onClose: () => void;
  /** Auto-post config (pre-fill). Null = defaults. */
  config: AutoPostStatus | null;
  /** Cached supported channels — [{ id, label: "TikTok - Coran TikTok" }]. */
  channels: ChannelOption[];
  onTriggered: (executionId: string) => void;
}) {
  const [platform, setPlatform] = useState("");
  const [caption, setCaption] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const defaultTarget = config?.platform_target ?? "random";
  const defaultTargetLabel =
    defaultTarget === "random"
      ? "random"
      : channels.find((c) => c.id === defaultTarget)?.label ?? defaultTarget;

  useEffect(() => {
    if (open) {
      setPlatform("");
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
      // Always publish DIRECTLY (shareNow) — the user requirement: videos
      // go live on the page immediately, never scheduled for a later date.
      body.post_mode = "now";
      // caption: always send — empty string means "apply the config caption
      // policy" (random least-used / the selected captions).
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
          Buffer and publishes it DIRECTLY on the page (share now). The
          caption comes from the config policy unless overridden below.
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
              <option value="">Config default ({defaultTargetLabel})</option>
              <option value="random">Random (least-posted platform)</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
            <p className="text-2xs text-mute mt-2">
              {channels.length > 0
                ? "pick a channel, or random to spread content evenly"
                : "no channel cached yet — refresh in the Auto Post settings"}
            </p>
          </div>
          <div className="flex items-center">
            <div className="w-full">
              <div className="flex items-center gap-2.5">
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full bg-success shrink-0"
                  aria-hidden
                />
                <span className="font-mono text-sm text-ink">
                  Publishes directly (share now)
                </span>
              </div>
              <p className="text-2xs text-mute mt-2">
                the video goes live on the page immediately — no queue, no
                scheduled date
              </p>
            </div>
          </div>
        </div>

        <div className="mb-2">
          <label className="block eyebrow mb-3">CAPTION (OPTIONAL OVERRIDE)</label>
          <textarea
            className="field-input min-h-[96px] resize-y"
            placeholder={
              config?.caption_mode === "selected"
                ? `leave empty = the ${config.selected_caption_ids?.length ?? 0} selected caption(s), least-used first`
                : "leave empty = the config caption policy (random, least-used first)"
            }
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            disabled={submitting}
            maxLength={2200}
          />
          <p className="text-2xs text-mute mt-2">
            empty = config caption policy · placeholders:{" "}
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
