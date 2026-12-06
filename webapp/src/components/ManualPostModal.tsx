"use client";

/**
 * ManualPostModal — "Post now" dialog for the Buffer publishing lane.
 *
 * A single toggle at the top simplifies the whole popup:
 *
 *   USE DEFAULT CONFIG (ON by default) — the run takes the platform AND
 *   the category policy straight from the Auto Post settings; only the
 *   caption may still be overridden below.
 *
 *   OFF — the two config sections appear and can override the defaults
 *   for this one run:
 *     - PLATFORM: "random" (least-posted platform) or one of the channels
 *       CACHED from Buffer ("TikTok - Coran TikTok") — no API request is
 *       spent to fill this list;
 *     - CATEGORIES: "random + min usage" (the least-posted category that
 *       still has an eligible video) or a hand-picked selection (same
 *       rotation, restricted to the selection; one pick = always it).
 *
 * The caption is ALWAYS an optional override: empty = the config caption
 * policy applies (random least-used / selected captions), resolved by the
 * worker at post time. The post is ALWAYS published directly on the page
 * (Buffer shareNow).
 *
 * On success the modal closes and the caller opens the live logs popup,
 * where the new post execution pops in (SSE) as the worker picks it up.
 */

import { useEffect, useState } from "react";
import type { AutoPostStatus } from "@/lib/types";
import { Toggle } from "@/components/Toggle";
import {
  CategoryPicker,
  type SelectedCategory,
} from "@/components/CategoryPicker";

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
  /** Auto-post config (default policy summary). Null = defaults. */
  config: AutoPostStatus | null;
  /** Cached supported channels — [{ id, label: "TikTok - Coran TikTok" }]. */
  channels: ChannelOption[];
  onTriggered: (executionId: string) => void;
}) {
  // "Use default config" — ON by default, reset every time the popup opens.
  const [useDefaults, setUseDefaults] = useState(true);
  const [platform, setPlatform] = useState("random");
  const [randomCategory, setRandomCategory] = useState(true);
  const [selectedCategories, setSelectedCategories] = useState<SelectedCategory[]>([]);
  const [caption, setCaption] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The default policy this run will use when the toggle stays ON.
  const defaultTarget = config?.platform_target ?? "random";
  const defaultTargetLabel =
    defaultTarget === "random"
      ? "random (least-posted platform)"
      : channels.find((c) => c.id === defaultTarget)?.label ?? defaultTarget;
  const defaultCategoriesLabel =
    config?.category_mode === "selected"
      ? `${config.selected_categories?.length ?? 0} selected categor${(config.selected_categories?.length ?? 0) === 1 ? "y" : "ies"}`
      : "random (least-posted category)";

  // Category names for the default summary chips.
  const defaultCategoryNames = (config?.selected_categories ?? []).map((c) => c.name);

  useEffect(() => {
    if (open) {
      setUseDefaults(true);
      setPlatform("random");
      setRandomCategory(true);
      setSelectedCategories([]);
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

  /** Client-side guard mirroring the server validation. */
  function validate(): string | null {
    if (!useDefaults && !randomCategory && selectedCategories.length === 0) {
      return "select at least one category, or re-enable random category";
    }
    return null;
  }

  async function submit() {
    setError(null);
    const clientError = validate();
    if (clientError) {
      setError(clientError);
      return;
    }
    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        // The platform + category policy toggle.
        use_defaults: useDefaults,
        // Always publish DIRECTLY (shareNow) — the user requirement: videos
        // go live on the page immediately, never scheduled for a later date.
        post_mode: "now",
        // caption: always send — empty string means "apply the config caption
        // policy" (random least-used / the selected captions).
        caption: caption.trim(),
      };
      if (!useDefaults) {
        body.platform = platform || "random";
        body.category_mode = randomCategory ? "random" : "selected";
        body.selected_category_ids = randomCategory
          ? []
          : selectedCategories.map((c) => c._id);
      }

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
        <p className="text-sm text-mute mb-6">
          The worker picks an unposted, non-bad video, uploads it to Buffer and
          publishes it DIRECTLY on the page (share now).
        </p>

        {/* The simplifying toggle: run with the saved defaults, or override. */}
        <div className="hairline-all bg-paperSoft/60 px-5 py-4 mb-6">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <div className="eyebrow mb-1">USE DEFAULT CONFIG</div>
              <p className="text-2xs text-mute">
                ON = this run uses the platform and the category policy from
                the Auto Post settings. OFF = pick them for this run only.
              </p>
            </div>
            <Toggle
              on={useDefaults}
              onToggle={(next) => {
                setError(null);
                setUseDefaults(next);
              }}
              disabled={submitting}
            />
          </div>

          {useDefaults && (
            <div className="mt-4 space-y-1.5">
              <div className="flex items-baseline gap-2.5">
                <span className="text-2xs text-mute font-mono uppercase tracking-wide-2 shrink-0 w-20">
                  platform
                </span>
                <span className="text-sm text-ink truncate" title={defaultTargetLabel}>
                  {defaultTargetLabel}
                </span>
              </div>
              <div className="flex items-baseline gap-2.5">
                <span className="text-2xs text-mute font-mono uppercase tracking-wide-2 shrink-0 w-20">
                  categories
                </span>
                <span
                  className="text-sm text-ink truncate"
                  title={
                    config?.category_mode === "selected"
                      ? defaultCategoryNames.join(", ")
                      : undefined
                  }
                >
                  {defaultCategoriesLabel}
                  {config?.category_mode === "selected" && defaultCategoryNames.length > 0 && (
                    <span className="text-mute">
                      {" "}
                      — {defaultCategoryNames.slice(0, 3).join(", ")}
                      {defaultCategoryNames.length > 3 ? "…" : ""}
                    </span>
                  )}
                </span>
              </div>
              {config?.category_mode === "selected" &&
                (config.selected_categories?.length ?? 0) === 0 && (
                  <p className="text-2xs text-warn font-mono mt-2">
                    ⚠ the default config has no category selected — this post
                    will stop (no category = no post). Turn the toggle off to
                    pick one.
                  </p>
                )}
            </div>
          )}
        </div>

        {/* The two override configs — only when the toggle is OFF. */}
        {!useDefaults && (
          <div className="space-y-6 mb-2">
            <div>
              <label className="block eyebrow mb-3">PLATFORM</label>
              <select
                className="field-input"
                value={platform}
                onChange={(e) => setPlatform(e.target.value)}
                disabled={submitting}
              >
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

            <div className="hairline-t pt-5">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
                <div>
                  <div className="eyebrow mb-3">RANDOM CATEGORY (LEAST-POSTED FIRST)</div>
                  <Toggle
                    on={randomCategory}
                    onToggle={(next) => {
                      setError(null);
                      setRandomCategory(next);
                    }}
                    disabled={submitting}
                  />
                  <p className="text-2xs text-mute mt-3">
                    ON = the worker takes the category with the fewest posted
                    videos that still has an eligible video. OFF = post only
                    from the categories you pick →
                  </p>
                </div>
                <div>
                  {!randomCategory ? (
                    <>
                      <div className="eyebrow mb-3">CATEGORIES TO USE (LEAST-POSTED FIRST)</div>
                      <CategoryPicker
                        selected={selectedCategories}
                        onChange={(next) => {
                          setError(null);
                          setSelectedCategories(next);
                        }}
                        disabled={submitting}
                      />
                      <p className="text-2xs text-mute mt-3">
                        one category = always that one · several = the
                        least-posted of them.
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="eyebrow mb-3">CATEGORIES TO USE</div>
                      <p className="text-sm text-mute italic">
                        disable random category to pick specific categories.
                      </p>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="mt-6">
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
