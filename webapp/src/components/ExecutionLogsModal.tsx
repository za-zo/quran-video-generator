"use client";

/**
 * ExecutionLogsModal — click-on-a-run popup with the run's live logs.
 *
 * Subscribes to /api/executions/[id]/logs/stream (SSE):
 *   - lines stream in while the pipeline runs (worker flushes ~1.5s),
 *   - status transitions + slice counters update live,
 *   - the stream self-closes (`done`) once the run reached a final state.
 *
 * Auto-scrolls to the latest line unless the operator scrolled up
 * (a "follow" jump button appears instead). Also offers:
 *   - cancel (queued/running runs),
 *   - a link to the run detail page (slices list),
 *   - the run params as chips.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { StatusBadge } from "./StatusBadge";
import { TriggerBadge } from "./TriggerBadge";
import { formatTimestamp } from "@/lib/format";
import type {
  ExecutionRunDoc,
  PostRunParams,
  RunParams,
} from "@/lib/types";

/** The raw params.platform value of a post execution ("random" or a channel id). */
function postParamsPlatform(execution: ExecutionRunDoc | null): string | null {
  if (!execution || execution.kind !== "post") return null;
  const p = (execution.params ?? null) as PostRunParams | null;
  return p?.platform ?? null;
}

const MAX_RENDERED_LINES = 1500;

function lineClass(line: string): string {
  if (line.includes("[worker]") || line.includes("[webapp]"))
    return "text-amber-200/80";
  if (line.includes("✓") || line.includes("réussi")) return "text-emerald-300/90";
  if (
    line.includes("✗") ||
    /[ÉéÉ]choué|failed|FAILED|ERROR|Traceback/i.test(line)
  )
    return "text-red-300/90";
  if (line.startsWith("──")) return "text-stone-600";
  if (line.startsWith("[") || line.includes("[BATCH]") || line.includes("[RÉSUMÉ]"))
    return "text-amber-100/90 font-medium";
  return "text-stone-300";
}

export function ExecutionLogsModal({
  executionId,
  onClose,
  initialExecution,
}: {
  executionId: string;
  onClose: () => void;
  /** Optional snapshot for instant paint before the stream connects. */
  initialExecution?: ExecutionRunDoc | null;
}) {
  const [execution, setExecution] = useState<ExecutionRunDoc | null>(
    initialExecution ?? null,
  );
  const [lines, setLines] = useState<string[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [hasLogs, setHasLogs] = useState(true);
  const [connected, setConnected] = useState(false);
  const [streamDone, setStreamDone] = useState(false);
  const [follow, setFollow] = useState(true);
  const [canceling, setCanceling] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  // Resolve the target channel id → "TikTok - Account" for post runs
  // (reads the local cache — zero Buffer requests).
  const [channelLabel, setChannelLabel] = useState<string | null>(null);
  const postPlatformId = postParamsPlatform(execution);

  useEffect(() => {
    if (!postPlatformId || postPlatformId === "random") {
      setChannelLabel(null);
      return;
    }
    let cancelled = false;
    fetch("/api/auto-post/channels", { cache: "no-store" })
      .then((r) => r.json())
      .then((data: any) => {
        if (cancelled) return;
        const ch = (data?.organizations ?? [])
          .flatMap((org: any) => org?.channels ?? [])
          .find((c: any) => String(c?.id) === postPlatformId);
        if (ch) {
          const names: Record<string, string> = {
            tiktok: "TikTok", instagram: "Instagram", facebook: "Facebook",
          };
          const platform = names[(ch.service || "").toLowerCase()] ?? ch.service;
          setChannelLabel(`${platform} - ${ch.name || ch.id}`);
        } else {
          setChannelLabel(null);
        }
      })
      .catch(() => setChannelLabel(null));
    return () => {
      cancelled = true;
    };
  }, [postPlatformId]);

  // --- SSE subscription ----------------------------------------------------
  useEffect(() => {
    const es = new EventSource(`/api/executions/${executionId}/logs/stream`);

    const onInit = (ev: MessageEvent) => {
      const d = JSON.parse(ev.data);
      setExecution(d.execution);
      setLines(d.lines ?? []);
      setTruncated(Boolean(d.truncated));
      setHasLogs(Boolean(d.hasLogs));
      setConnected(true);
      setStreamDone(false);
    };
    const onLines = (ev: MessageEvent) => {
      const d = JSON.parse(ev.data);
      setLines((prev) => [...prev, ...(d.lines ?? [])]);
    };
    const onStatus = (ev: MessageEvent) => {
      const d = JSON.parse(ev.data);
      setExecution(d.execution);
    };
    const onDone = () => {
      setStreamDone(true);
      setConnected(false);
      es.close();
    };
    const onError = () => setConnected(false);

    es.addEventListener("init", onInit as any);
    es.addEventListener("lines", onLines as any);
    es.addEventListener("status", onStatus as any);
    es.addEventListener("done", onDone as any);
    es.addEventListener("error", onError as any);

    return () => {
      es.close();
    };
  }, [executionId]);

  // --- Auto-scroll -----------------------------------------------------------
  useEffect(() => {
    if (!follow) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, follow]);

  // --- Escape to close ---------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    setFollow(atBottom);
  };

  const run = execution;
  const live = run ? ["queued", "starting", "running"].includes(run.status) : false;
  const isPost = run?.kind === "post";
  const postParams = (isPost ? run?.params : null) as PostRunParams | null | undefined;
  const params = (!isPost ? run?.params : null) as RunParams | null | undefined;

  const paramChips = useMemo(() => {
    if (postParams) {
      const chips: { label: string; value: string }[] = [
        {
          label: "platform",
          value:
            postParams.platform === "random" || !postParams.platform
              ? "random"
              : channelLabel ?? "custom channel",
        },
        { label: "mode", value: postParams.post_mode || "now" },
      ];
      // Caption policy — never a caption text (captions come from the
      // /captions library): random least-used, or a fixed selection.
      if (postParams.caption_mode === "selected") {
        chips.push({
          label: "captions",
          value: `${postParams.selected_caption_ids?.length ?? 0} selected`,
        });
      } else if (postParams.caption_mode) {
        chips.push({ label: "captions", value: "random" });
      }
      return chips;
    }
    if (!params) return [];
    const chips: { label: string; value: string }[] = [
      { label: "audios", value: String(params.audio_count) },
    ];
    if (params.clips_per_audio != null) chips.push({ label: "clips/audio", value: String(params.clips_per_audio) });
    if (params.clip_duration != null) chips.push({ label: "duration", value: `${params.clip_duration}s` });
    if (params.recency_decay_minutes != null)
      chips.push({ label: "decay", value: `${params.recency_decay_minutes}m` });
    if (params.category_cooldown != null)
      chips.push({ label: "cooldown", value: String(params.category_cooldown) });
    if (params.smoke_test) chips.push({ label: "smoke", value: "test" });
    if (params.log_level && params.log_level !== "INFO")
      chips.push({ label: "logs", value: params.log_level });
    return chips;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, postParams, channelLabel]);

  const visibleLines = useMemo(
    () => lines.slice(-MAX_RENDERED_LINES),
    [lines],
  );
  const hiddenCount = Math.max(0, lines.length - visibleLines.length);

  async function requestCancel() {
    setCanceling(true);
    try {
      const res = await fetch(`/api/executions/${executionId}/cancel`, { method: "POST" });
      const data = await res.json();
      if (res.ok && data.execution) setExecution(data.execution);
    } finally {
      setCanceling(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-ink/30 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-paper hairline-all w-full max-w-4xl shadow-lg max-h-[92vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-8 py-6 hairline-b flex items-start justify-between gap-6">
          <div className="min-w-0">
            <div className="flex items-center gap-4 flex-wrap mb-2">
              <div className="eyebrow">RUN LOGS</div>
              {run && <StatusBadge status={run.status} />}
              {run && <TriggerBadge trigger={run.trigger} />}
              {live && !run?.cancel_requested && (
                <span className="flex items-center gap-1.5 font-mono text-2xs uppercase tracking-wide-2 text-accentSoft">
                  <span
                    className="inline-block w-1.5 h-1.5 rounded-full bg-accentSoft animate-pulse"
                    aria-hidden
                  />
                  {connected ? "live" : "connecting…"}
                </span>
              )}
              {run?.cancel_requested && (
                <span className="font-mono text-2xs uppercase tracking-wide-2 text-warn">
                  canceling…
                </span>
              )}
            </div>
            <h2 className="font-serif text-2xl break-words min-w-0">
              {run?.run_label || run?.github_run_id || executionId}
            </h2>
            <div className="text-2xs text-mute num mt-1 flex flex-wrap gap-x-3">
              <span>created {run ? formatTimestamp(run.created_at) : "—"}</span>
              {run?.started_at && <span>started {formatTimestamp(run.started_at)}</span>}
              {run?.completed_at && <span>done {formatTimestamp(run.completed_at)}</span>}
              <span className="text-mute/70">{executionId}</span>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {live && (
              <button
                type="button"
                className="btn-danger"
                onClick={requestCancel}
                disabled={canceling || Boolean(run?.cancel_requested)}
              >
                {run?.cancel_requested || canceling ? "Canceling…" : "Cancel run"}
              </button>
            )}
            {run?.kind !== "post" && (
              <Link href={`/executions/${executionId}`} className="btn-ghost" onClick={(e) => e.stopPropagation()}>
                Slices →
              </Link>
            )}
            <button
              type="button"
              onClick={onClose}
              className="text-mute hover:text-ink transition-colors font-mono text-sm px-2"
              aria-label="Close"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Progress strip */}
        {run && (
          <div className="px-8 py-3 hairline-b-soft flex items-center gap-8 flex-wrap">
            <div className="num text-sm">
              <span className="text-mute text-2xs uppercase tracking-wide-2 mr-2">Slices</span>
              <span className="text-ink">{run.total_slices ?? 0}</span>
            </div>
            <div className="num text-sm">
              <span className="text-mute text-2xs uppercase tracking-wide-2 mr-2">Success</span>
              <span className="text-success">{run.success_count ?? 0}</span>
            </div>
            <div className="num text-sm">
              <span className="text-mute text-2xs uppercase tracking-wide-2 mr-2">Failed</span>
              <span className="text-failed">{run.failed_count ?? 0}</span>
            </div>
            {live && run.status === "queued" && (
              <span className="font-mono text-2xs uppercase tracking-wide-2 text-mute">
                waiting for the worker…
              </span>
            )}
            {paramChips.length > 0 && (
              <div className="ml-auto flex items-center gap-2 flex-wrap">
                {paramChips.map((c) => (
                  <span
                    key={c.label}
                    className="num text-2xs text-mute hairline-all px-2 py-0.5"
                    title={`${c.label}: ${c.value}`}
                  >
                    {c.label} {c.value}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Console */}
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="flex-1 min-h-[240px] max-h-[52vh] overflow-y-auto scroll-archive bg-ink px-6 py-4"
        >
          {!hasLogs && (
            <p className="text-stone-400 text-sm font-mono">
              No captured logs for this run — it was triggered by GitHub
              Actions, which kept its logs outside MongoDB. Runs started from
              the webapp (auto or manual) are fully captured here.
            </p>
          )}
          {truncated && (
            <p className="text-stone-500 text-2xs font-mono mb-2">
              … log start truncated (only the last 5 000 lines are kept) …
            </p>
          )}
          {hiddenCount > 0 && (
            <p className="text-stone-500 text-2xs font-mono mb-2">
              … {hiddenCount} earlier lines not rendered …
            </p>
          )}
          {visibleLines.map((line, i) => (
            <div
              key={i}
              className={`font-mono text-xs leading-relaxed whitespace-pre-wrap break-all ${lineClass(line)}`}
            >
              {line || "\u00A0"}
            </div>
          ))}
          {visibleLines.length === 0 && hasLogs && (
            <p className="text-stone-400 text-sm font-mono">
              {live ? "waiting for the first log lines…" : "no log lines"}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="px-8 py-4 hairline-t flex items-center justify-between gap-4">
          <div className="text-2xs text-mute num flex gap-4 flex-wrap">
            {run?.error_message && (
              <span className="text-failed" title={run.error_message}>
                {run.error_message.slice(0, 120)}
              </span>
            )}
            <span>{lines.length} lines</span>
            {!streamDone && !live && run && <span>final</span>}
          </div>
          {!follow && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                setFollow(true);
                const el = scrollRef.current;
                if (el) el.scrollTop = el.scrollHeight;
              }}
            >
              ↓ Follow latest
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
