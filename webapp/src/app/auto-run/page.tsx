"use client";

/**
 * /auto-run — the auto-production control room.
 *
 * One page to:
 *   - toggle auto production on/off (takes effect immediately — the
 *     background worker re-reads the config every few seconds),
 *   - set the interval between runs (default 1h) and the max number of
 *     runs allowed at the same time (default 1),
 *   - configure the default run params used by every scheduled run
 *     (same knobs as the old GitHub Actions workflow inputs),
 *   - run the pipeline manually right now,
 *   - watch the scheduler state live (next run countdown, worker
 *     heartbeat, active/queued runs, recent runs with live status).
 *
 * Live data comes from the same SSE stream as the executions list
 * (/api/executions/live, pageSize=5 for the recent-runs strip).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { Toggle } from "@/components/Toggle";
import { CountdownTimer } from "@/components/CountdownTimer";
import { StatusBadge } from "@/components/StatusBadge";
import { TriggerBadge } from "@/components/TriggerBadge";
import { ManualRunModal } from "@/components/ManualRunModal";
import { ExecutionLogsModal } from "@/components/ExecutionLogsModal";
import { RunParamsForm, valueFromParams, type RunParamsFormValue } from "@/components/RunParamsForm";
import { FormField } from "@/components/FormField";
import { formatRelative } from "@/lib/format";
import type {
  AutoRunStatus,
  ExecutionsPageData,
  ExecutionRunDoc,
  RunParams,
} from "@/lib/types";

export default function AutoRunPage() {
  const [config, setConfig] = useState<AutoRunStatus | null>(null);
  const [live, setLive] = useState<ExecutionsPageData | null>(null);
  const [intervalInput, setIntervalInput] = useState("60");
  const [concurrencyInput, setConcurrencyInput] = useState("1");
  const [paramsForm, setParamsForm] = useState<RunParamsFormValue>(() =>
    valueFromParams({}),
  );
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [openLogsId, setOpenLogsId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const dirty = useRef(false);

  // --- Load the full config once (+ refresh the status fields) ---------------
  const loadConfig = async () => {
    try {
      const res = await fetch("/api/auto-run/config", { cache: "no-store" });
      const cfg = (await res.json()) as AutoRunStatus & { error?: string };
      if (!res.ok) throw new Error(cfg?.error ?? `HTTP ${res.status}`);
      setLoadError(null);
      setConfig(cfg);
      if (!dirty.current) {
        setIntervalInput(String(cfg.interval_minutes ?? 60));
        setConcurrencyInput(String(cfg.max_concurrent_runs ?? 1));
        setParamsForm(valueFromParams(cfg.params ?? {}));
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

  // --- Live recent runs + scheduler state --------------------------------------
  useEffect(() => {
    const es = new EventSource(`/api/executions/live?pageSize=5`);
    const onSnapshot = (ev: MessageEvent) => setLive(JSON.parse(ev.data));
    es.addEventListener("snapshot", onSnapshot as any);
    return () => es.close();
  }, []);

  const recentRuns: ExecutionRunDoc[] = live?.runs ?? [];
  const autoRun = live?.autoRun ?? null;
  const enabled = autoRun ? autoRun.enabled : Boolean(config?.enabled);
  const workerOnline = autoRun ? autoRun.workerOnline : Boolean(config?.worker_online);
  const nextRunAt = autoRun ? autoRun.nextRunAt : config?.next_run_at ?? null;
  const runningCount = autoRun?.runningCount ?? config?.running_count ?? 0;
  const queuedCount = autoRun?.queuedCount ?? config?.queued_count ?? 0;

  const markDirty = () => {
    dirty.current = true;
    setFeedback(null);
  };

  // --- Save (PUT) -----------------------------------------------------------------
  async function save() {
    setSaving(true);
    setFeedback(null);
    try {
      const params: Record<string, unknown> = {};
      const f = paramsForm;
      if (f.audio_count !== "") params.audio_count = parseInt(f.audio_count, 10);
      if (f.clips_per_audio !== "") params.clips_per_audio = parseInt(f.clips_per_audio, 10);
      if (f.clip_duration !== "") params.clip_duration = parseInt(f.clip_duration, 10);
      if (f.recency_decay_minutes !== "")
        params.recency_decay_minutes = parseInt(f.recency_decay_minutes, 10);
      if (f.category_cooldown !== "")
        params.category_cooldown = parseInt(f.category_cooldown, 10);
      if (f.log_level) params.log_level = f.log_level;
      if (f.smoke_test) params.smoke_test = true;

      const res = await fetch("/api/auto-run/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled,
          interval_minutes: parseInt(intervalInput, 10) || 60,
          max_concurrent_runs: parseInt(concurrencyInput, 10) || 1,
          params,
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

  // --- Toggle on/off ------------------------------------------------------------------
  async function toggleEnabled(next: boolean) {
    setToggling(true);
    setFeedback(null);
    try {
      // Apply the toggle on top of the last SAVED config (not the possibly
      // dirty form) so flipping the switch never saves half-edited values.
      const savedParams = config?.params ?? {};
      const params: Record<string, unknown> = { ...savedParams };
      const res = await fetch("/api/auto-run/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: next,
          interval_minutes: config?.interval_minutes ?? 60,
          max_concurrent_runs: config?.max_concurrent_runs ?? 1,
          params,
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
      setConcurrencyInput(String(data.max_concurrent_runs ?? 1));
      setParamsForm(valueFromParams(data.params ?? {}));
      setFeedback({ ok: true, text: data?.message ?? "saved" });
    } catch (e) {
      setFeedback({ ok: false, text: e instanceof Error ? e.message : "network error" });
    } finally {
      setToggling(false);
    }
  }

  const nextRunChip = useMemo(() => {
    if (!enabled) return { label: "AUTO OFF", tone: "text-mute" };
    if (!workerOnline)
      return { label: "WORKER OFFLINE", tone: "text-warn" };
    return null;
  }, [enabled, workerOnline]);

  return (
    <>
      <PageHeader
        eyebrow="PIPELINE"
        title="Auto Run"
        meta="Background production, managed from this webapp — the Dokploy worker executes runs and streams logs back here."
        actions={
          <div className="flex items-center gap-4 flex-wrap">
            {nextRunChip && (
              <span className={`num text-2xs uppercase tracking-wide-2 hairline-all px-3 py-1.5 ${nextRunChip.tone}`}>
                {nextRunChip.label}
              </span>
            )}
            <button type="button" className="btn-primary" onClick={() => setManualOpen(true)}>
              ▸ Run now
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
            <div className="eyebrow mb-3">AUTO PRODUCTION</div>
            <Toggle on={enabled} onToggle={toggleEnabled} disabled={toggling} />
          </div>
          <div className="hairline-t pt-4">
            <div className="eyebrow mb-3">NEXT RUN</div>
            {enabled ? (
              nextRunAt ? (
                <CountdownTimer target={nextRunAt} serverNow={config?.server_now} />
              ) : (
                <span className="num text-sm text-warn">no run scheduled — save the config</span>
              )
            ) : (
              <span className="text-mute text-sm">paused</span>
            )}
          </div>
          <div className="hairline-t pt-4">
            <div className="eyebrow mb-3">SCHEDULER</div>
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
            <div className="eyebrow mb-3">ACTIVE / QUEUED</div>
            <div className="num text-2xl">
              <span className="text-ink">{runningCount}</span>
              <span className="text-mute/50"> / </span>
              <span className="text-inkSoft">{queuedCount}</span>
            </div>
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

          <div className="grid grid-cols-2 md:grid-cols-3 gap-x-8 gap-y-2 mb-10">
            <FormField label="Interval (minutes)" hint="time between scheduled runs — 60 = 1 hour">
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
            <FormField label="Max runs at once" hint="how many runs may execute in parallel (default 1)">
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
          </div>

          <div className="eyebrow mb-4">DEFAULT RUN PARAMS — used by every scheduled run</div>
          <RunParamsForm
            value={paramsForm}
            onChange={(v) => {
              markDirty();
              setParamsForm(v);
            }}
            disabled={saving}
            emptyHint="pipeline default"
          />

          <div className="flex items-center gap-4 hairline-t pt-6 mt-4 flex-wrap">
            <button type="button" className="btn-primary" onClick={save} disabled={saving || toggling}>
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

        {/* Recent runs */}
        <section>
          <div className="hairline-b pb-3 mb-2 flex items-baseline justify-between">
            <div className="eyebrow">RECENT RUNS</div>
            <Link href="/executions" className="quiet-link text-xs font-mono uppercase tracking-wide-2">
              all executions →
            </Link>
          </div>
          {recentRuns.length === 0 ? (
            <p className="text-mute text-sm italic py-6">No runs yet — start one with “Run now”.</p>
          ) : (
            <ul>
              {recentRuns.map((run) => (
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
                    <div className="col-span-2 num text-2xs text-mute">
                      {run.success_count ?? 0}✓ · {run.failed_count ?? 0}✗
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
            <li>The worker (same container as this webapp) reads this configuration every few seconds.</li>
            <li>When auto production is ON and the countdown reaches zero, a run is queued with the default params above.</li>
            <li>Runs start as soon as a slot is free (see “Max runs at once”). Extra runs wait in the queue.</li>
            <li>Every run&rsquo;s logs are captured — click any run to watch them live, including status changes.</li>
          </ol>
        </section>
      </div>

      {/* Modals */}
      {openLogsId && (
        <ExecutionLogsModal
          executionId={openLogsId}
          onClose={() => setOpenLogsId(null)}
          initialExecution={recentRuns.find((r) => r._id === openLogsId) ?? null}
        />
      )}
      <ManualRunModal
        open={manualOpen}
        onClose={() => setManualOpen(false)}
        defaults={config?.params ?? null}
        onTriggered={(executionId) => {
          setManualOpen(false);
          setOpenLogsId(executionId);
        }}
      />
    </>
  );
}
