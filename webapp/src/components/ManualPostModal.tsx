"use client";

/**
 * ManualPostModal — "Post now" dialog for the Buffer publishing lane.
 *
 * A single toggle at the top simplifies the whole popup:
 *
 *   USE DEFAULT CONFIG (ON by default) — the run takes the platform, the
 *   category policy AND the caption policy straight from the Auto Post
 *   settings.
 *
 *   OFF — the three config sections appear and can override the defaults
 *   for this one run:
 *     - PLATFORM: "random" (least-posted platform) or one of the channels
 *       CACHED from Buffer ("TikTok - Coran TikTok") — no API request is
 *       spent to fill this list;
 *     - CATEGORIES: "random + min usage" (the least-posted category that
 *       still has an eligible video) or a hand-picked selection (same
 *       rotation, restricted to the selection; one pick = always it);
 *     - CAPTIONS: "random + min usage" (the least-used caption of the
 *       whole library) or a hand-picked selection (same least-used rule,
 *       restricted to the selection).
 *
 * A caption can NEVER be typed by hand in this popup: the caption text
 * always comes from the caption library managed on the /captions page.
 * Want to use a caption? Create it there first, then select it here.
 *
 * The post is ALWAYS published directly on the page (Buffer shareNow).
 *
 * On success the modal closes and the caller opens the live logs popup,
 * where the new post execution pops in (SSE) as the worker picks it up.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import type { AutoPostStatus } from "@/lib/types";
import { Toggle } from "@/components/Toggle";
import {
  CategoryPicker,
  type SelectedCategory,
} from "@/components/CategoryPicker";
import {
  CaptionPicker,
  type SelectedCaption,
} from "@/components/CaptionPicker";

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
  // Caption policy — same shape as the category policy. A caption can
  // never be typed here: pick from the library (created on /captions).
  const [randomCaption, setRandomCaption] = useState(true);
  const [selectedCaptions, setSelectedCaptions] = useState<SelectedCaption[]>([]);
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
  const defaultCaptionsLabel =
    config?.caption_mode === "selected"
      ? `${config.selected_captions?.length ?? 0} selected caption${(config.selected_captions?.length ?? 0) === 1 ? "" : "s"}`
      : "random (least-used caption)";

  // Category names for the default summary chips.
  const defaultCategoryNames = (config?.selected_categories ?? []).map((c) => c.name);
  // Caption names for the default summary chips.
  const defaultCaptionNames = (config?.selected_captions ?? []).map((c) => c.name);

  useEffect(() => {
    if (open) {
      setUseDefaults(true);
      setPlatform("random");
      setRandomCategory(true);
      setSelectedCategories([]);
      setRandomCaption(true);
      setSelectedCaptions([]);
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
    if (!useDefaults) {
      if (!randomCategory && selectedCategories.length === 0) {
        return "select at least one category, or re-enable random category";
      }
      if (!randomCaption && selectedCaptions.length === 0) {
        return "select at least one caption, or re-enable random caption";
      }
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
        // The platform + category + caption policy toggle.
        use_defaults: useDefaults,
        // Always publish DIRECTLY (shareNow) — the user requirement: videos
        // go live on the page immediately, never scheduled for a later date.
        post_mode: "now",
      };
      if (!useDefaults) {
        body.platform = platform || "random";
        body.category_mode = randomCategory ? "random" : "selected";
        body.selected_category_ids = randomCategory
          ? []
          : selectedCategories.map((c) => c._id);
        // Caption policy — NEVER a caption text: the caption always comes
        // from the /captions library (create it there, then select it).
        body.caption_mode = randomCaption ? "random" : "selected";
        body.selected_caption_ids = randomCaption
          ? []
          : selectedCaptions.map((c) => c._id);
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
                ON = this run uses the platform, the category policy and the
                caption policy from the Auto Post settings. OFF = pick them
                for this run only.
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
              <div className="flex items-baseline gap-2.5">
                <span className="text-2xs text-mute font-mono uppercase tracking-wide-2 shrink-0 w-20">
                  captions
                </span>
                <span
                  className="text-sm text-ink truncate"
                  title={
                    config?.caption_mode === "selected"
                      ? defaultCaptionNames.join(", ")
                      : undefined
                  }
                >
                  {defaultCaptionsLabel}
                  {config?.caption_mode === "selected" && defaultCaptionNames.length > 0 && (
                    <span className="text-mute">
                      {" "}
                      — {defaultCaptionNames.slice(0, 3).join(", ")}
                      {defaultCaptionNames.length > 3 ? "…" : ""}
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
              {config?.caption_mode === "selected" &&
                (config.selected_captions?.length ?? 0) === 0 && (
                  <p className="text-2xs text-warn font-mono mt-2">
                    ⚠ the default config has no caption selected — this post
                    will stop (no caption = no post). Turn the toggle off to
                    pick one.
                  </p>
                )}
              {config?.captions_count === 0 && (
                <p className="text-2xs text-warn font-mono mt-2">
                  ⚠ the caption library is empty — create captions on the
                  /captions page first (no caption = no post).
                </p>
              )}
            </div>
          )}
        </div>

        {/* The three override configs — only when the toggle is OFF. */}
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

            {/* Caption policy — same shape as the category policy. The
                caption text is NEVER typed here: it always comes from the
                caption library managed on /captions. */}
            <div className="hairline-t pt-5">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
                <div>
                  <div className="eyebrow mb-3">RANDOM CAPTION (LEAST-USED FIRST)</div>
                  <Toggle
                    on={randomCaption}
                    onToggle={(next) => {
                      setError(null);
                      setRandomCaption(next);
                    }}
                    disabled={submitting}
                  />
                  <p className="text-2xs text-mute mt-3">
                    ON = the worker takes the caption with the fewest usages
                    from the whole library. OFF = post only with the captions
                    you pick →
                  </p>
                  <p className="text-2xs text-mute mt-2">
                    captions are managed on the{" "}
                    <Link href="/captions" className="quiet-link">
                      /captions
                    </Link>{" "}
                    page · {config?.captions_count ?? 0} caption(s) in the
                    library
                  </p>
                </div>
                <div>
                  {!randomCaption ? (
                    <>
                      <div className="eyebrow mb-3">CAPTIONS TO USE (LEAST-USED FIRST)</div>
                      <CaptionPicker
                        selected={selectedCaptions}
                        onChange={(next) => {
                          setError(null);
                          setSelectedCaptions(next);
                        }}
                        disabled={submitting}
                      />
                      <p className="text-2xs text-mute mt-3">
                        one caption = always that one · several = the
                        least-used of them. A caption cannot be typed here —
                        create it on /captions first, then select it.
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="eyebrow mb-3">CAPTIONS TO USE</div>
                      <p className="text-sm text-mute italic">
                        disable random caption to pick specific captions.
                      </p>
                    </>
                  )}
                </div>
              </div>
              {(config?.captions_count ?? 0) === 0 && (
                <p className="text-2xs text-warn font-mono mt-4">
                  ⚠ the caption library is empty — every post will stop until
                  you create at least one caption on the /captions page (no
                  caption = no post).
                </p>
              )}
            </div>
          </div>
        )}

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
