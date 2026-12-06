"use client";

/**
 * /auto-post — the Buffer publishing control room.
 *
 * One page to:
 *   - connect a Buffer API key and cache the account info: the "Refresh
 *     from Buffer" button fetches organizations + channels ONCE and stores
 *     them in MongoDB, so posting never re-fetches them (quota: a post
 *     costs ~2 requests — upload + createPost — instead of ~10 before);
 *   - toggle auto posting on/off (takes effect immediately — the worker
 *     re-reads the config every few seconds);
 *   - set the interval between posts and the max number of posts running
 *     at the same time;
 *   - choose where each post goes: "random" (the platform with the fewest
 *     posts so far) or one of the cached channels ("TikTok - Coran TikTok");
 *   - choose the caption policy: random (least-used caption of the whole
 *     library) or a selected set of captions (least-used among those).
 *     Managed on the /captions page; no caption = no post;
 *   - choose the category policy: random (the category with the fewest
 *     posted videos — uncategorized outputs count as their own bucket) or
 *     a selected set of categories (same rotation among those); one pick
 *     = always that category;
 *   - watch the Buffer API quota: totals per day / per month + the
 *     complete per-request log (name, datetime, status);
 *   - publish one video manually with per-run overrides — the popup's
 *     "use default config" toggle (ON by default) reuses the platform +
 *     category policy from this page, or lets you override them per run;
 *   - watch everything live: next post countdown, worker heartbeat,
 *     recent post executions (same SSE stream as /executions, kind=post).
 *
 * Every post is published DIRECTLY on the page (Buffer shareNow) — never
 * scheduled for a later date.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { Toggle } from "@/components/Toggle";
import { CountdownTimer } from "@/components/CountdownTimer";
import { StatusBadge } from "@/components/StatusBadge";
import { TriggerBadge } from "@/components/TriggerBadge";
import { ManualPostModal } from "@/components/ManualPostModal";
import { ExecutionLogsModal } from "@/components/ExecutionLogsModal";
import { FormField } from "@/components/FormField";
import { CaptionPicker, type SelectedCaption } from "@/components/CaptionPicker";
import { CategoryPicker, type SelectedCategory } from "@/components/CategoryPicker";
import { BufferUsagePanel } from "@/components/BufferUsagePanel";
import { formatRelative, formatTimestamp } from "@/lib/format";
import type {
  AutoPostStatus,
  ExecutionsPageData,
  ExecutionRunDoc,
} from "@/lib/types";

type ChannelOption = { id: string; label: string; service: string };

type ChannelsResponse = {
  organizations?: {
    id: string;
    name: string;
    channels: {
      id: string;
      name: string;
      service: string;
      type: string;
      supported: boolean;
      organization_id?: string;
    }[];
  }[];
  fetched_at?: string | null;
  total_supported_channels?: number;
  warning?: string | null;
  error?: string;
};

export default function AutoPostPage() {
  const [config, setConfig] = useState<AutoPostStatus | null>(null);
  const [live, setLive] = useState<ExecutionsPageData | null>(null);
  const [intervalInput, setIntervalInput] = useState("60");
  const [concurrencyInput, setConcurrencyInput] = useState("1");
  const [platformInput, setPlatformInput] = useState("random");
  const [randomCaption, setRandomCaption] = useState(true);
  const [selectedCaptions, setSelectedCaptions] = useState<SelectedCaption[]>([]);
  const [randomCategory, setRandomCategory] = useState(true);
  const [selectedCategories, setSelectedCategories] = useState<SelectedCategory[]>([]);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [keyFeedback, setKeyFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [channels, setChannels] = useState<ChannelsResponse | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [openLogsId, setOpenLogsId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const dirty = useRef(false);

  // --- Load the full config once (+ refresh the status fields) ---------------
  const loadConfig = async () => {
    try {
      const res = await fetch("/api/auto-post/config", { cache: "no-store" });
      const cfg = (await res.json()) as AutoPostStatus & { error?: string };
      if (!res.ok) throw new Error(cfg?.error ?? `HTTP ${res.status}`);
      setLoadError(null);
      setConfig(cfg);
      if (!dirty.current) {
        setIntervalInput(String(cfg.interval_minutes ?? 60));
        setConcurrencyInput(String(cfg.max_concurrent_posts ?? 1));
        setPlatformInput(String(cfg.platform_target ?? "random"));
        setRandomCaption(cfg.caption_mode !== "selected");
        if (Array.isArray(cfg.selected_captions)) {
          setSelectedCaptions(cfg.selected_captions);
        }
        setRandomCategory(cfg.category_mode !== "selected");
        if (Array.isArray(cfg.selected_categories)) {
          setSelectedCategories(cfg.selected_categories);
        }
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "failed to load config");
    }
  };

  useEffect(() => {
    loadConfig();
    const t = setInterval(loadConfig, 15_000);
    return () => clearInterval(t);
  }, []);

  // --- Cached channels (DB read only — zero quota) ----------------------------
  const loadChannels = async () => {
    try {
      const res = await fetch("/api/auto-post/channels", { cache: "no-store" });
      const data: ChannelsResponse = await res.json();
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      setChannels(data);
    } catch {
      // keep whatever was loaded; the page still works
    }
  };

  useEffect(() => {
    loadChannels();
  }, []);

  // --- Live recent posts + scheduler state -------------------------------------
  useEffect(() => {
    const es = new EventSource(`/api/executions/live?kind=post&pageSize=5`);
    const onSnapshot = (ev: MessageEvent) => setLive(JSON.parse(ev.data));
    es.addEventListener("snapshot", onSnapshot as any);
    return () => es.close();
  }, []);

  const recentPosts: ExecutionRunDoc[] = live?.runs ?? [];
  const autoPost = live?.autoPost ?? null;
  const enabled = autoPost ? autoPost.enabled : Boolean(config?.enabled);
  const workerOnline = autoPost ? autoPost.workerOnline : Boolean(config?.worker_online);
  const nextPostAt = autoPost ? autoPost.nextPostAt : config?.next_post_at ?? null;
  const runningCount = autoPost?.runningCount ?? config?.running_count ?? 0;
  const queuedCount = autoPost?.queuedCount ?? config?.queued_count ?? 0;
  const unpostedCount = config?.unposted_count ?? 0;

  // Channel options for the platform select: "TikTok - Coran TikTok".
  const channelOptions: ChannelOption[] = (channels?.organizations ?? [])
    .flatMap((org) => org.channels)
    .filter((c) => c.supported)
    .map((c) => ({
      id: c.id,
      label: `${platformLabel(c.service)} - ${c.name || c.id}`,
      service: c.service,
    }));

  const selectedChannel = channelOptions.find((c) => c.id === platformInput);
  const platformMissing = platformInput !== "random" && !selectedChannel;

  const markDirty = () => {
    dirty.current = true;
    setFeedback(null);
  };

  // --- Save (PUT) ---------------------------------------------------------------
  async function save(extra: Record<string, unknown> = {}) {
    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/auto-post/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled,
          interval_minutes: parseInt(intervalInput, 10) || 60,
          max_concurrent_posts: parseInt(concurrencyInput, 10) || 1,
          platform_target: platformInput || "random",
          caption_mode: randomCaption ? "random" : "selected",
          selected_caption_ids: randomCaption ? [] : selectedCaptions.map((c) => c._id),
          category_mode: randomCategory ? "random" : "selected",
          selected_category_ids: randomCategory ? [] : selectedCategories.map((c) => c._id),
          post_mode: "now",
          ...extra,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const fe = data?.fieldErrors
          ? Object.entries(data.fieldErrors)
              .map(([k, v]) => `${k}: ${v}`)
              .join(" · ")
          : null;
        setFeedback({ ok: false, text: fe ?? data?.error ?? `HTTP ${res.status}` });
        return;
      }
      dirty.current = false;
      setConfig(data);
      setFeedback({ ok: true, text: data?.message ?? "saved" });
    } catch (e) {
      setFeedback({ ok: false, text: e instanceof Error ? e.message : "network error" });
    } finally {
      setSaving(false);
    }
  }

  // --- Toggle on/off ---------------------------------------------------------------
  async function toggleEnabled(next: boolean) {
    setToggling(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/auto-post/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: next,
          interval_minutes: config?.interval_minutes ?? 60,
          max_concurrent_posts: config?.max_concurrent_posts ?? 1,
          platform_target: config?.platform_target ?? "random",
          caption_mode: config?.caption_mode ?? "random",
          selected_caption_ids: config?.selected_caption_ids ?? [],
          category_mode: config?.category_mode ?? "random",
          selected_category_ids: config?.selected_category_ids ?? [],
          post_mode: "now",
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, text: data?.error ?? `HTTP ${res.status}` });
        return;
      }
      setConfig(data);
      dirty.current = false;
      setIntervalInput(String(data.interval_minutes ?? 60));
      setConcurrencyInput(String(data.max_concurrent_posts ?? 1));
      setPlatformInput(String(data.platform_target ?? "random"));
      setRandomCaption(data.caption_mode !== "selected");
      setSelectedCaptions(Array.isArray(data.selected_captions) ? data.selected_captions : []);
      setRandomCategory(data.category_mode !== "selected");
      setSelectedCategories(Array.isArray(data.selected_categories) ? data.selected_categories : []);
      setFeedback({ ok: true, text: data?.message ?? "saved" });
    } catch (e) {
      setFeedback({ ok: false, text: e instanceof Error ? e.message : "network error" });
    } finally {
      setToggling(false);
    }
  }

  // --- Buffer key -------------------------------------------------------------------
  async function saveKey() {
    const key = apiKeyInput.trim();
    if (!key) {
      setKeyFeedback({ ok: false, text: "paste a key first" });
      return;
    }
    setSavingKey(true);
    setKeyFeedback(null);
    try {
      const res = await fetch("/api/auto-post/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled,
          interval_minutes: config?.interval_minutes ?? 60,
          max_concurrent_posts: config?.max_concurrent_posts ?? 1,
          platform_target: config?.platform_target ?? "random",
          caption_mode: config?.caption_mode ?? "random",
          selected_caption_ids: config?.selected_caption_ids ?? [],
          category_mode: config?.category_mode ?? "random",
          selected_category_ids: config?.selected_category_ids ?? [],
          post_mode: "now",
          buffer_api_key: key,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setKeyFeedback({ ok: false, text: data?.error ?? `HTTP ${res.status}` });
        return;
      }
      setConfig(data);
      setApiKeyInput("");
      setKeyFeedback({
        ok: true,
        text: "API key saved — click “Refresh from Buffer” to cache your channels",
      });
    } catch (e) {
      setKeyFeedback({ ok: false, text: e instanceof Error ? e.message : "network error" });
    } finally {
      setSavingKey(false);
    }
  }

  // --- Refresh account info from Buffer (spends 1-2 requests, ON PURPOSE) -----------
  async function refreshFromBuffer() {
    setRefreshing(true);
    setKeyFeedback(null);
    try {
      const res = await fetch("/api/auto-post/channels/refresh", { method: "POST" });
      const data: ChannelsResponse & { message?: string; request_count?: number } =
        await res.json();
      if (!res.ok) {
        setKeyFeedback({ ok: false, text: data?.error ?? `HTTP ${res.status}` });
        return;
      }
      await loadChannels();
      setKeyFeedback(
        data?.message
          ? { ok: data.total_supported_channels ? data.total_supported_channels > 0 : true, text: data.message }
          : { ok: true, text: "channels refreshed" },
      );
    } catch (e) {
      setKeyFeedback({ ok: false, text: e instanceof Error ? e.message : "network error" });
    } finally {
      setRefreshing(false);
    }
  }

  const nextPostChip = !enabled
    ? { label: "AUTO POST OFF", tone: "text-mute" }
    : !workerOnline
      ? { label: "POSTER OFFLINE", tone: "text-warn" }
      : null;

  return (
    <>
      <PageHeader
        eyebrow="PUBLISHING"
        title="Auto Post"
        meta="Automatic social publishing via Buffer — the worker picks an unposted video and a caption, then posts to TikTok / Instagram / Facebook for you."
        actions={
          <div className="flex items-center gap-4 flex-wrap">
            {nextPostChip && (
              <span className={`num text-2xs uppercase tracking-wide-2 hairline-all px-3 py-1.5 ${nextPostChip.tone}`}>
                {nextPostChip.label}
              </span>
            )}
            <button type="button" className="btn-primary" onClick={() => setManualOpen(true)}>
              ▸ Post now
            </button>
          </div>
        }
      />

      <div className="px-8 py-10 space-y-12 max-w-6xl">
        {loadError && (
          <p className="text-sm text-failed font-mono">failed to load config: {loadError}</p>
        )}

        {/* Status cards */}
        <section className="grid grid-cols-2 md:grid-cols-4 gap-8">
          <div className="hairline-t pt-4">
            <div className="eyebrow mb-3">AUTO POST</div>
            <Toggle on={enabled} onToggle={toggleEnabled} disabled={toggling} />
          </div>
          <div className="hairline-t pt-4">
            <div className="eyebrow mb-3">NEXT POST</div>
            {enabled ? (
              nextPostAt ? (
                <CountdownTimer target={nextPostAt} serverNow={config?.server_now} />
              ) : (
                <span className="num text-sm text-warn">no post scheduled — save the config</span>
              )
            ) : (
              <span className="text-mute text-sm">paused</span>
            )}
          </div>
          <div className="hairline-t pt-4">
            <div className="eyebrow mb-3">POSTER</div>
            <span
              className={`inline-flex items-center gap-2 font-mono text-2xs uppercase tracking-wide-2 ${
                workerOnline ? "text-success" : "text-warn"
              }`}
              title={workerOnline ? "worker heartbeat is fresh" : "no fresh heartbeat — is the container running?"}
            >
              <span className={`inline-block w-1.5 h-1.5 rounded-full ${workerOnline ? "bg-success animate-pulse" : "bg-warn"}`} aria-hidden />
              {workerOnline ? "ONLINE" : "OFFLINE"}
            </span>
          </div>
          <div className="hairline-t pt-4">
            <div className="eyebrow mb-3">UNPOSTED / ACTIVE / QUEUED</div>
            <div className="num text-2xl flex items-baseline gap-2">
              <span className="text-ink" title="successful outputs not yet posted or bad">{unpostedCount}</span>
              <span className="text-mute/50 text-lg">|</span>
              <span className="text-ink">{runningCount}</span>
              <span className="text-mute/50"> / </span>
              <span className="text-inkSoft">{queuedCount}</span>
            </div>
          </div>
        </section>

        {/* Buffer connection + cached channels */}
        <section>
          <div className="hairline-b pb-3 mb-8 flex items-baseline justify-between gap-4 flex-wrap">
            <div className="eyebrow">BUFFER CONNECTION</div>
            <span className="text-2xs text-mute">
              create the key at publish.buffer.com → Settings → API
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-2 mb-6">
            <FormField
              label="Buffer API key"
              hint={
                config?.api_key_set
                  ? `key saved${config.api_key_from_env ? " (from the environment)" : ""} — ${config.api_key_masked}`
                  : "no key yet — the worker falls back to the BUFFER_API_KEY env var"
              }
            >
              <input
                type="password"
                autoComplete="off"
                className="field-input num"
                placeholder="paste a new personal API key to save…"
                value={apiKeyInput}
                onChange={(e) => {
                  setApiKeyInput(e.target.value);
                  setKeyFeedback(null);
                }}
                disabled={savingKey}
              />
            </FormField>
            <div className="flex items-end gap-3 pb-6 flex-wrap">
              <button type="button" className="btn-primary" onClick={saveKey} disabled={savingKey || !apiKeyInput.trim()}>
                {savingKey ? "Saving…" : "Save key"}
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={refreshFromBuffer}
                disabled={refreshing}
                title="Fetch organizations + channels from Buffer once and cache them in the database (~2 API requests)"
              >
                {refreshing ? "Refreshing…" : "⟳ Refresh from Buffer"}
              </button>
              {keyFeedback && (
                <span
                  className={`text-sm font-mono ${keyFeedback.ok ? "text-success" : "text-failed"}`}
                  role="status"
                >
                  {keyFeedback.text}
                </span>
              )}
            </div>
          </div>

          {/* Cached channels */}
          <div className="mb-4">
            <div className="eyebrow mb-3 flex items-baseline justify-between gap-4 flex-wrap">
              <span>CACHED CHANNELS</span>
              {channels?.fetched_at && (
                <span className="text-2xs text-mute font-mono" title={formatTimestamp(channels.fetched_at)}>
                  cached {formatRelative(channels.fetched_at)} · reading this list costs 0 request
                </span>
              )}
            </div>
            {channels?.organizations?.length ? (
              <div className="space-y-4">
                {channels.organizations.map((org) => (
                  <div key={org.id} className="hairline-t pt-3">
                    <div className="text-xs text-mute num mb-2">{org.name || org.id}</div>
                    {org.channels.length === 0 ? (
                      <p className="text-sm text-mute italic">no channel in this organization</p>
                    ) : (
                      <ul className="flex flex-wrap gap-2">
                        {org.channels.map((c) => (
                          <li
                            key={c.id}
                            className={`hairline-all px-3 py-1.5 text-xs font-mono ${
                              c.supported ? "text-ink" : "text-mute"
                            }`}
                            title={
                              c.supported
                                ? `auto-post can publish here (${c.service}${c.type ? " · " + c.type : ""})`
                                : `${c.service} is not supported by auto-post (TikTok / Instagram / Facebook only)`
                            }
                          >
                            {platformLabel(c.service)} - {c.name || c.id}
                            {!c.supported && <span className="text-mute/70"> (unsupported)</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-mute italic">
                Nothing cached yet — click “Refresh from Buffer”. Account info is fetched
                once and stored in the database, so every post spends its quota on
                publishing instead of re-reading ids.
              </p>
            )}
            <p className="text-2xs text-mute mt-4">
              Channels are connected inside Buffer (publish.buffer.com → Channels) — the API
              key can only list them. Click “Refresh from Buffer” after connecting a new
              channel or changing your Buffer account.
            </p>
          </div>
        </section>

        {/* Settings form */}
        <section>
          <div className="hairline-b pb-3 mb-8 flex items-baseline justify-between">
            <div className="eyebrow">SETTINGS</div>
            <span className="text-2xs text-mute">
              saved changes apply within seconds — no restart needed
            </span>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-x-8 gap-y-2 mb-8">
            <FormField label="Interval (minutes)" hint="time between scheduled posts — 60 = 1 hour">
              <input
                type="number" min={1} max={1440} step={1}
                className="field-input num"
                value={intervalInput}
                onChange={(e) => {
                  markDirty();
                  setIntervalInput(e.target.value);
                }}
              />
            </FormField>
            <FormField label="Max posts at once" hint="how many posts may run in parallel (default 1)">
              <input
                type="number" min={1} max={10} step={1}
                className="field-input num"
                value={concurrencyInput}
                onChange={(e) => {
                  markDirty();
                  setConcurrencyInput(e.target.value);
                }}
              />
            </FormField>
            <FormField
              label="Platform"
              hint={
                platformMissing
                  ? "the saved channel is no longer cached — refresh from Buffer or pick another"
                  : "random = the platform with the fewest posts so far"
              }
            >
              <select
                className={`field-input ${platformMissing ? "field-input-error" : ""}`}
                value={platformInput}
                onChange={(e) => {
                  markDirty();
                  setPlatformInput(e.target.value);
                }}
              >
                <option value="random">Random — least-posted platform</option>
                {channelOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
                {platformMissing && (
                  <option value={platformInput}>
                    ⚠ unknown channel — refresh from Buffer
                  </option>
                )}
              </select>
            </FormField>
            <FormField label="Publishing" hint="every post is published directly on the page — never scheduled">
              <div className="field-input flex items-center gap-2 select-none bg-paperSoft">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-success" aria-hidden />
                <span className="font-mono text-sm text-ink">Publish directly (share now)</span>
              </div>
            </FormField>
          </div>

          {/* Caption policy */}
          <div className="hairline-t pt-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
              <div>
                <div className="eyebrow mb-3">RANDOM CAPTION (LEAST-USED FIRST)</div>
                <Toggle
                  on={randomCaption}
                  onToggle={(next) => {
                    markDirty();
                    setRandomCaption(next);
                  }}
                />
                <p className="text-2xs text-mute mt-3">
                  ON = every post takes the caption with the fewest usages from the
                  whole library. OFF = post only with the captions you pick →
                </p>
                <p className="text-2xs text-mute mt-2">
                  managed on the{" "}
                  <Link href="/captions" className="quiet-link">
                    /captions
                  </Link>{" "}
                  page · {config?.captions_count ?? 0} caption(s) in the library
                </p>
              </div>
              <div>
                {!randomCaption ? (
                  <>
                    <div className="eyebrow mb-3">CAPTIONS TO USE (LEAST-USED FIRST)</div>
                    <CaptionPicker
                      selected={selectedCaptions}
                      onChange={(next) => {
                        markDirty();
                        setSelectedCaptions(next);
                      }}
                    />
                    <p className="text-2xs text-mute mt-3">
                      one caption = always that one · several = the least-used of them.
                      No caption selected = the worker stops and posts nothing.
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
                ⚠ the caption library is empty — every post will fail until you create
                at least one caption on the /captions page (no caption = no post).
              </p>
            )}
          </div>

          {/* Category policy */}
          <div className="hairline-t pt-6 mt-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
              <div>
                <div className="eyebrow mb-3">RANDOM CATEGORY (LEAST-POSTED FIRST)</div>
                <Toggle
                  on={randomCategory}
                  onToggle={(next) => {
                    markDirty();
                    setRandomCategory(next);
                  }}
                />
                <p className="text-2xs text-mute mt-3">
                  ON = each post takes a video from the category with the
                  fewest posted videos so far (even spread, uncategorized
                  outputs count as their own bucket). OFF = post only from
                  the categories you pick →
                </p>
                <p className="text-2xs text-mute mt-2">
                  managed on the{" "}
                  <Link href="/categories" className="quiet-link">
                    /categories
                  </Link>{" "}
                  page · {config?.categories_count ?? 0} categor
                  {(config?.categories_count ?? 0) === 1 ? "y" : "ies"} available
                </p>
              </div>
              <div>
                {!randomCategory ? (
                  <>
                    <div className="eyebrow mb-3">CATEGORIES TO USE (LEAST-POSTED FIRST)</div>
                    <CategoryPicker
                      selected={selectedCategories}
                      onChange={(next) => {
                        markDirty();
                        setSelectedCategories(next);
                      }}
                    />
                    <p className="text-2xs text-mute mt-3">
                      one category = always that one · several = the least-posted
                      of them. No category selected = the worker stops and posts
                      nothing.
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
            {randomCategory === false && selectedCategories.length === 0 && (
              <p className="text-2xs text-warn font-mono mt-4">
                ⚠ no category selected — every post will stop until you pick at
                least one category above (no category = no post).
              </p>
            )}
          </div>

          <div className="flex items-center gap-4 hairline-t pt-6 mt-6 flex-wrap">
            <button type="button" className="btn-primary" onClick={() => save()} disabled={saving || toggling}>
              {saving ? "Saving…" : "Save configuration"}
            </button>
            {feedback && (
              <span
                className={`text-sm font-mono ${feedback.ok ? "text-success" : "text-failed"}`}
                role="status"
              >
                {feedback.text}
              </span>
            )}
          </div>
        </section>

        {/* Buffer API usage + request log */}
        <BufferUsagePanel />

        {/* Recent posts */}
        <section>
          <div className="hairline-b pb-3 mb-2 flex items-baseline justify-between">
            <div className="eyebrow">RECENT POSTS</div>
            <Link href="/executions?kind=post" className="quiet-link text-xs font-mono uppercase tracking-wide-2">
              all post executions →
            </Link>
          </div>
          {recentPosts.length === 0 ? (
            <p className="text-mute text-sm italic py-6">
              No posts yet — start one with “Post now” or enable auto posting.
            </p>
          ) : (
            <ul>
              {recentPosts.map((run) => (
                <li key={run._id} className="hairline-b-soft last:border-b-0">
                  <button
                    type="button"
                    onClick={() => setOpenLogsId(run._id)}
                    className="w-full grid grid-cols-12 gap-4 px-2 py-4 items-center hover:bg-paperRaised/50 transition-colors text-left"
                  >
                    <div className="col-span-3">
                      <StatusBadge status={run.status} />
                    </div>
                    <div className="col-span-4 num text-xs text-inkSoft truncate">
                      {run.run_label || run.github_run_id || "—"}
                    </div>
                    <div className="col-span-2">
                      <TriggerBadge trigger={run.trigger} />
                    </div>
                    <div className="col-span-2 num text-2xs text-mute truncate" title={run.posted_in ?? undefined}>
                      {run.posted_in || run.posted_platform || "—"}
                    </div>
                    <div className="col-span-1 num text-2xs text-mute text-right">
                      {formatRelative(run.created_at)}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* How it works */}
        <section className="hairline-t pt-8">
          <div className="eyebrow mb-4">HOW IT WORKS</div>
          <ol className="text-sm text-mute space-y-2 list-decimal list-inside max-w-3xl">
            <li>Paste your Buffer API key and click “Refresh from Buffer” — organizations and channels are fetched once and cached in the database (this costs 1-2 API requests, one time).</li>
            <li>Create captions on the /captions page. Each post picks the least-used caption (from the whole library, or from the ones you select in the settings).</li>
            <li>When auto post is ON and the countdown reaches zero, the worker queues a post with the settings above.</li>
            <li>Each post picks a video output that is not yet posted and not flagged bad — from the category with the fewest posted videos so far (the whole library, or only the ones you select in the settings) — atomically, so parallel posts never pick the same video — uploads it to Buffer and creates the post on the selected platform. This spends ~2 requests (upload + createPost); account info comes from the cache.</li>
            <li>Every Buffer request is logged (name, datetime, status) and counted per day / per month in the API usage section above.</li>
            <li>The video is then marked as posted on the /outputs page with the channel it went to (“TikTok - account name”).</li>
            <li>“Post now” opens a popup with a single simplifying toggle: use default config (ON by default) reuses the platform and category policy from this page for that one run — turn it OFF to pick a platform and categories for that post only.</li>
          </ol>
        </section>
      </div>

      {/* Modals */}
      {openLogsId && (
        <ExecutionLogsModal
          executionId={openLogsId}
          onClose={() => setOpenLogsId(null)}
          initialExecution={recentPosts.find((r) => r._id === openLogsId) ?? null}
        />
      )}
      <ManualPostModal
        open={manualOpen}
        onClose={() => setManualOpen(false)}
        config={config}
        channels={channelOptions}
        onTriggered={(executionId) => {
          setManualOpen(false);
          setOpenLogsId(executionId);
        }}
      />
    </>
  );
}

/** Pretty platform name ("tiktok" → "TikTok"). */
function platformLabel(service: string): string {
  const names: Record<string, string> = {
    tiktok: "TikTok",
    instagram: "Instagram",
    facebook: "Facebook",
  };
  return names[(service || "").toLowerCase()] ?? service;
}
