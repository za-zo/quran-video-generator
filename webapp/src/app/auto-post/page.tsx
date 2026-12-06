"use client";

/**
 * /auto-post — the Buffer publishing control room.
 *
 * One page to:
 *   - connect a Buffer API key (personal access key) and list the channels
 *     connected in the Buffer account (channels themselves are connected
 *     inside Buffer — publish.buffer.com → Channels);
 *   - toggle auto posting on/off (takes effect immediately — the worker
 *     re-reads the config every few seconds);
 *   - set the interval between posts (default 1h) and the max number of
 *     posts running at the same time (default 1);
 *   - choose where each post goes: TikTok / Instagram / Facebook / random
 *     (random = the platform with the fewest posts so far);
 *   - set the global caption (with {{audio_name}} / {{video_url}}
 *     placeholders) and the Buffer scheduling mode (now / queue / draft);
 *   - publish one video manually with per-run overrides;
 *   - watch everything live: next post countdown, worker heartbeat,
 *     recent post executions (same SSE stream as /executions, kind=post).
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
import { formatRelative } from "@/lib/format";
import type {
  AutoPostStatus,
  ExecutionsPageData,
  ExecutionRunDoc,
} from "@/lib/types";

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
    }[];
  }[];
  supported?: string[];
  total_supported_channels?: number;
  warning?: string | null;
  error?: string;
};

const PLATFORM_OPTIONS = [
  { label: "Random — least-posted platform", value: "random" },
  { label: "TikTok", value: "tiktok" },
  { label: "Instagram", value: "instagram" },
  { label: "Facebook", value: "facebook" },
];

const MODE_OPTIONS = [
  { label: "Publish now", value: "now" },
  { label: "Add to Buffer queue", value: "queue" },
  { label: "Save as draft", value: "draft" },
];

export default function AutoPostPage() {
  const [config, setConfig] = useState<AutoPostStatus | null>(null);
  const [live, setLive] = useState<ExecutionsPageData | null>(null);
  const [intervalInput, setIntervalInput] = useState("60");
  const [concurrencyInput, setConcurrencyInput] = useState("1");
  const [platformInput, setPlatformInput] = useState("random");
  const [modeInput, setModeInput] = useState("now");
  const [captionInput, setCaptionInput] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [keyFeedback, setKeyFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [channels, setChannels] = useState<ChannelsResponse | null>(null);
  const [loadingChannels, setLoadingChannels] = useState(false);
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
        setModeInput(String(cfg.post_mode ?? "now"));
        setCaptionInput(String(cfg.caption ?? ""));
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
          post_mode: modeInput || "now",
          caption: captionInput,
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
          post_mode: config?.post_mode ?? "now",
          caption: config?.caption ?? "",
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
      setModeInput(String(data.post_mode ?? "now"));
      setCaptionInput(String(data.caption ?? ""));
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
          post_mode: config?.post_mode ?? "now",
          caption: config?.caption ?? "",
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
      setChannels(null);
      setKeyFeedback({ ok: true, text: "API key saved — click “Test connection” to verify it" });
    } catch (e) {
      setKeyFeedback({ ok: false, text: e instanceof Error ? e.message : "network error" });
    } finally {
      setSavingKey(false);
    }
  }

  async function testConnection() {
    setLoadingChannels(true);
    setKeyFeedback(null);
    try {
      const res = await fetch("/api/auto-post/channels", { cache: "no-store" });
      const data: ChannelsResponse = await res.json();
      setChannels(data);
      if (!res.ok) {
        setKeyFeedback({ ok: false, text: data?.error ?? `HTTP ${res.status}` });
        return;
      }
      const n = data.total_supported_channels ?? 0;
      setKeyFeedback(
        n > 0
          ? { ok: true, text: `Connection OK — ${n} publishable channel(s) found` }
          : { ok: false, text: data?.warning ?? "No supported channel connected in Buffer" },
      );
    } catch (e) {
      setKeyFeedback({ ok: false, text: e instanceof Error ? e.message : "network error" });
    } finally {
      setLoadingChannels(false);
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
        meta="Automatic social publishing via Buffer — the worker picks an unposted video and posts it to TikTok / Instagram / Facebook for you."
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

        {/* Buffer connection */}
        <section>
          <div className="hairline-b pb-3 mb-8 flex items-baseline justify-between">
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
            <div className="flex items-end gap-3 pb-6">
              <button type="button" className="btn-primary" onClick={saveKey} disabled={savingKey || !apiKeyInput.trim()}>
                {savingKey ? "Saving…" : "Save key"}
              </button>
              <button type="button" className="btn-ghost" onClick={testConnection} disabled={loadingChannels}>
                {loadingChannels ? "Testing…" : "Test connection"}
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

          {channels && (
            <div className="mb-4">
              <div className="eyebrow mb-3">CONNECTED CHANNELS (IN BUFFER)</div>
              {channels.organizations?.length ? (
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
                              {c.name || c.id} · {c.service}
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
                  No organization with channels — connect a channel in Buffer first.
                </p>
              )}
              <p className="text-2xs text-mute mt-4">
                Channels are connected inside Buffer (publish.buffer.com → Channels) — the API
                key can only list them. TikTok / Instagram / Facebook channels are publishable
                by auto-post.
              </p>
            </div>
          )}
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
            <FormField label="Platform" hint="random = the platform with the fewest posts so far">
              <select
                className="field-input"
                value={platformInput}
                onChange={(e) => {
                  markDirty();
                  setPlatformInput(e.target.value);
                }}
              >
                {PLATFORM_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Scheduling" hint="how Buffer handles every created post">
              <select
                className="field-input"
                value={modeInput}
                onChange={(e) => {
                  markDirty();
                  setModeInput(e.target.value);
                }}
              >
                {MODE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </FormField>
          </div>

          <FormField
            label="Global caption"
            hint="used by every scheduled post · placeholders: {{audio_name}} {{video_url}} · “Post now” can override it per run"
          >
            <textarea
              className="field-input min-h-[88px] resize-y"
              placeholder="e.g. {{audio_name}} — coran, sourate… (hashtags, emojis…)"
              value={captionInput}
              onChange={(e) => {
                markDirty();
                setCaptionInput(e.target.value);
              }}
              maxLength={2200}
            />
          </FormField>

          <div className="flex items-center gap-4 hairline-t pt-6 mt-4 flex-wrap">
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
                      {run.posted_platform || run.posted_in || "—"}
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
            <li>Connect your TikTok / Instagram / Facebook channels in Buffer, create an API key (publish.buffer.com → Settings → API) and paste it above.</li>
            <li>When auto post is ON and the countdown reaches zero, the worker queues a post with the settings above.</li>
            <li>Each post picks a random video output that is not yet posted and not flagged bad — atomically, so parallel posts never pick the same video — uploads it to Buffer and creates the post on the selected platform.</li>
            <li>“Random” sends each post to the platform with the fewest posts so far, so content spreads evenly.</li>
            <li>Every post is an execution: click it to watch its logs live. The video is then marked as posted (posted_in) on the /outputs page.</li>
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
        onTriggered={(executionId) => {
          setManualOpen(false);
          setOpenLogsId(executionId);
        }}
      />
    </>
  );
}
