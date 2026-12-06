"use client";

/**
 * ExecutionsView — the live executions console (client side of /executions).
 *
 * Everything lives in the URL (status, trigger, from, to, q, sort, dir,
 * page, pageSize) so filtered views are shareable. The view:
 *
 *   - fetches GET /api/executions for the current filters,
 *   - subscribes to /api/executions/live (SSE) with the SAME filters, so
 *     new runs appear, statuses flip and counters move without any
 *     refresh — the "live" feel the operator asked for;
 *   - opens the logs popup (ExecutionLogsModal) when a row is clicked;
 *   - offers "Run now" (manual trigger, params pre-filled from the
 *     auto-run config) and per-row cancel;
 *   - shows the next scheduled run countdown + worker status.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { PageHeader } from "./PageHeader";
import { StatusBadge } from "./StatusBadge";
import { TriggerBadge } from "./TriggerBadge";
import { CountdownTimer } from "./CountdownTimer";
import { ExecutionLogsModal } from "./ExecutionLogsModal";
import { ManualRunModal } from "./ManualRunModal";
import { formatRelative } from "@/lib/format";
import type {
  AutoRunStatus,
  ExecutionRunDoc,
  ExecutionsPageData,
  RunParams,
} from "@/lib/types";

const STATUS_TABS = [
  { label: "all", value: null },
  { label: "queued", value: "queued" },
  { label: "running", value: "running" },
  { label: "success", value: "success" },
  { label: "failed", value: "failed" },
  { label: "partial", value: "partial" },
  { label: "skipped", value: "skipped" },
  { label: "canceled", value: "canceled" },
];

const TRIGGER_TABS = [
  { label: "all", value: null },
  { label: "auto", value: "auto" },
  { label: "manual", value: "manual" },
  { label: "github", value: "github" },
];

const KIND_TABS = [
  { label: "all", value: null },
  { label: "production", value: "pipeline" },
  { label: "posts", value: "post" },
];

const SORT_OPTIONS = [
  { label: "Created", value: "created" },
  { label: "Status", value: "status" },
  { label: "Trigger", value: "trigger" },
  { label: "Slices", value: "slices" },
  { label: "Success", value: "success" },
  { label: "Failed", value: "failed" },
  { label: "Run", value: "run" },
];

const PAGE_SIZE_OPTIONS = [12, 20, 50, 100];
const LIVE_STATUSES = ["queued", "starting", "running"];

function localDateToISO(v: string, endOfDay: boolean): string {
  const [y, m, d] = v.split("-").map((x) => parseInt(x, 10));
  return endOfDay
    ? new Date(y, (m || 1) - 1, d || 1, 23, 59, 59, 999).toISOString()
    : new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0).toISOString();
}

function isoToLocalDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const p = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function ExecutionsView() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const status = searchParams.get("status");
  const trigger = searchParams.get("trigger");
  const kind = searchParams.get("kind");
  const from = searchParams.get("from");
  const to = searchParams.get("to");
  const q = searchParams.get("q") ?? "";
  const sort = searchParams.get("sort") ?? "created";
  const dir = searchParams.get("dir") === "asc" ? "asc" : "desc";
  const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10) || 1);
  const pageSizeRaw = parseInt(searchParams.get("pageSize") ?? "20", 10);
  const pageSize = PAGE_SIZE_OPTIONS.includes(pageSizeRaw) ? pageSizeRaw : 20;

  const [data, setData] = useState<ExecutionsPageData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [searchInput, setSearchInput] = useState(q);
  const [openLogsId, setOpenLogsId] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [configParams, setConfigParams] = useState<RunParams | null>(null);
  const [cancelingId, setCancelingId] = useState<string | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const paramsString = useMemo(() => searchParams.toString(), [searchParams]);

  // --- URL helpers ------------------------------------------------------------
  const setParams = useCallback(
    (patch: Record<string, string | null>, resetPage = true) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === "") next.delete(k);
        else next.set(k, v);
      }
      if (resetPage && !("page" in patch)) next.delete("page");
      const qs = next.toString();
      router.replace(qs ? `/executions?${qs}` : "/executions", { scroll: false });
    },
    [router, searchParams],
  );

  // Keep the search input in sync when the URL changes (back button, presets).
  useEffect(() => {
    setSearchInput(q);
  }, [q]);

  // --- Config params for the manual-run prefill --------------------------------
  useEffect(() => {
    let cancelled = false;
    fetch("/api/auto-run/config", { cache: "no-store" })
      .then((r) => r.json())
      .then((cfg: AutoRunStatus) => {
        if (!cancelled) setConfigParams(cfg?.params ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // --- Fetch on filter change -----------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(`/api/executions?${paramsString}`, { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json())?.error ?? `HTTP ${r.status}`);
        return r.json();
      })
      .then((d: ExecutionsPageData) => {
        if (!cancelled) {
          setData(d);
          setLoadError(null);
        }
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "failed to load");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [paramsString]);

  // --- Live SSE subscription (same filters) ----------------------------------------
  useEffect(() => {
    const es = new EventSource(`/api/executions/live?${paramsString}`);
    const onSnapshot = (ev: MessageEvent) => {
      setLive(true);
      setData(JSON.parse(ev.data));
    };
    es.addEventListener("snapshot", onSnapshot as any);
    es.onerror = () => setLive(false);
    return () => {
      es.close();
      setLive(false);
    };
  }, [paramsString]);

  // --- Search debounce --------------------------------------------------------------
  const onSearchChange = (value: string) => {
    setSearchInput(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => setParams({ q: value || null }), 400);
  };

  const onDateChange = (key: "from" | "to", value: string) => {
    if (!value) {
      setParams({ [key]: null });
      return;
    }
    setParams({ [key]: localDateToISO(value, key === "to") });
  };

  const applyPreset = (days: number | null) => {
    if (days === null) {
      setParams({ from: null, to: null });
      return;
    }
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (days - 1));
    setParams({ from: start.toISOString(), to: null });
  };

  const hasDateFilter = Boolean(from || to);

  // Which quick preset (if any) matches the current `from` (no `to` set):
  // today => 1, a week window => 7, a month window => 30.
  const activePresetDays = (() => {
    if (!from || to) return null;
    const f = new Date(from);
    f.setHours(0, 0, 0, 0);
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const diff = Math.round((now.getTime() - f.getTime()) / 86_400_000);
    return [1, 7, 30].includes(diff) ? diff : null;
  })();

  const cancelRun = async (id: string) => {
    setCancelingId(id);
    try {
      await fetch(`/api/executions/${id}/cancel`, { method: "POST" });
    } finally {
      setCancelingId(null);
    }
  };

  const runs: ExecutionRunDoc[] = data?.runs ?? [];
  const total = data?.total ?? 0;
  const totalPages = data?.totalPages ?? 1;
  const currentPage = data?.page ?? page;
  const autoRun = data?.autoRun;
  const autoPost = data?.autoPost;

  return (
    <>
      <PageHeader
        eyebrow="PIPELINE"
        title="Executions"
        meta="Every run — auto, manual or legacy GitHub Actions. Click a run for its live logs."
        actions={
          <div className="flex items-center gap-4 flex-wrap">
            {/* Live indicator */}
            <span
              className="flex items-center gap-1.5 font-mono text-2xs uppercase tracking-wide-2"
              title={live ? "live updates active (server-sent events)" : "live updates offline — retrying"}
            >
              <span
                className={`inline-block w-1.5 h-1.5 rounded-full ${
                  live ? "bg-success animate-pulse" : "bg-mute"
                }`}
                aria-hidden
              />
              <span className={live ? "text-success" : "text-mute"}>{live ? "live" : "…"}</span>
            </span>

            {/* Next auto run chip */}
            {autoRun?.enabled ? (
              <Link
                href="/auto-run"
                className="num text-2xs text-inkSoft hairline-all px-3 py-1.5 hover:bg-paperRaised transition-colors flex items-center gap-2"
                title="open auto-run settings"
              >
                <span className="text-mute uppercase tracking-wide-2">NEXT RUN</span>
                <CountdownTimer
                  target={autoRun.nextRunAt}
                  dueLabel="due — waiting for a slot"
                />
              </Link>
            ) : (
              <Link
                href="/auto-run"
                className="num text-2xs text-mute hairline-all px-3 py-1.5 hover:bg-paperRaised transition-colors uppercase tracking-wide-2"
                title="auto production is disabled — open settings"
              >
                AUTO OFF
              </Link>
            )}

            {autoRun && !autoRun.workerOnline && (
              <span
                className="num text-2xs text-warn hairline-all px-3 py-1.5 uppercase tracking-wide-2"
                title="the scheduler worker is not heartbeating — queued runs will wait"
              >
                SCHEDULER OFFLINE
              </span>
            )}

            {autoPost?.enabled && (
              <Link
                href="/auto-post"
                className="num text-2xs text-inkSoft hairline-all px-3 py-1.5 hover:bg-paperRaised transition-colors flex items-center gap-2"
                title="open auto-post settings"
              >
                <span className="text-mute uppercase tracking-wide-2">NEXT POST</span>
                <CountdownTimer
                  target={autoPost.nextPostAt}
                  dueLabel="due — waiting for a slot"
                />
              </Link>
            )}

            {autoPost && !autoPost.workerOnline && (
              <span
                className="num text-2xs text-warn hairline-all px-3 py-1.5 uppercase tracking-wide-2"
                title="the posting worker is not heartbeating — queued posts will wait"
              >
                POSTER OFFLINE
              </span>
            )}

            <button type="button" className="btn-primary" onClick={() => setManualOpen(true)}>
              ▸ Run now
            </button>
          </div>
        }
      />

      <div className="px-8 py-8 space-y-6">
        {/* Filters */}
        <section className="space-y-4">
          {/* Status + trigger tabs */}
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-1 flex-wrap">
              {STATUS_TABS.map((t) => (
                <button
                  key={t.label}
                  type="button"
                  onClick={() => setParams({ status: t.value })}
                  className={`px-3 py-1.5 text-xs uppercase tracking-wide-2 font-mono transition-colors ${
                    status === t.value || (!status && !t.value)
                      ? "bg-ink text-paper"
                      : "text-mute hover:text-ink hover:bg-paperRaised"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1 flex-wrap">
              <span className="eyebrow mr-1">TRIGGER</span>
              {TRIGGER_TABS.map((t) => (
                <button
                  key={t.label}
                  type="button"
                  onClick={() => setParams({ trigger: t.value })}
                  className={`px-3 py-1.5 text-xs uppercase tracking-wide-2 font-mono transition-colors ${
                    trigger === t.value || (!trigger && !t.value)
                      ? "bg-ink text-paper"
                      : "text-mute hover:text-ink hover:bg-paperRaised"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          {/* Kind tabs: production runs vs social posts */}
          <div className="flex items-center gap-1 flex-wrap">
            <span className="eyebrow mr-1">TYPE</span>
            {KIND_TABS.map((t) => (
              <button
                key={t.label}
                type="button"
                onClick={() => setParams({ kind: t.value })}
                className={`px-3 py-1.5 text-xs uppercase tracking-wide-2 font-mono transition-colors ${
                  kind === t.value || (!kind && !t.value)
                    ? "bg-ink text-paper"
                    : "text-mute hover:text-ink hover:bg-paperRaised"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* Search + date range */}
          <div className="flex items-end gap-6 flex-wrap">
            <div className="flex-1 min-w-[220px] max-w-md">
              <label className="block eyebrow mb-2">SEARCH</label>
              <input
                type="search"
                className="field-input"
                placeholder="run label or id…"
                value={searchInput}
                onChange={(e) => onSearchChange(e.target.value)}
              />
            </div>
            <div>
              <label className="block eyebrow mb-2">START DATE</label>
              <input
                type="date"
                className="field-input num"
                value={isoToLocalDate(from)}
                max={isoToLocalDate(to) || undefined}
                onChange={(e) => onDateChange("from", e.target.value)}
              />
            </div>
            <div>
              <label className="block eyebrow mb-2">END DATE</label>
              <input
                type="date"
                className="field-input num"
                value={isoToLocalDate(to)}
                min={isoToLocalDate(from) || undefined}
                onChange={(e) => onDateChange("to", e.target.value)}
              />
            </div>
            <div className="flex items-center gap-1 flex-wrap pb-1">
              <span className="eyebrow mr-1">QUICK</span>
              {[
                { label: "Today", days: 1 },
                { label: "7 days", days: 7 },
                { label: "30 days", days: 30 },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => applyPreset(p.days)}
                  className={`px-2.5 py-1 text-2xs uppercase tracking-wide-2 font-mono transition-colors ${
                    activePresetDays === p.days
                      ? "text-accent border-b border-accent"
                      : "text-mute hover:text-ink"
                  }`}
                >
                  {p.label}
                </button>
              ))}
              {(q || hasDateFilter || status || trigger || kind) && (
                <button
                  type="button"
                  onClick={() => {
                    router.replace("/executions", { scroll: false });
                  }}
                  className="px-2.5 py-1 text-2xs uppercase tracking-wide-2 font-mono text-mute hover:text-failed transition-colors ml-2"
                >
                  ✕ clear all
                </button>
              )}
            </div>
          </div>

          {/* Sort */}
          <div className="flex items-center gap-4 flex-wrap">
            <div className="eyebrow">SORT</div>
            <div className="flex items-center gap-4 flex-wrap">
              {SORT_OPTIONS.map((opt) => {
                const isActive = sort === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() =>
                      setParams({ sort: opt.value, dir: isActive ? dir : "desc" }, false)
                    }
                    className={`text-2xs uppercase tracking-wide-2 font-mono transition-colors ${
                      isActive ? "text-accent border-b border-accent pb-0.5" : "text-mute hover:text-ink"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => setParams({ dir: dir === "desc" ? "asc" : "desc" }, false)}
              className="ml-auto inline-flex items-center justify-center w-7 h-7 hairline-all text-mute hover:text-ink hover:bg-paperRaised transition-colors"
              aria-label={`Sort ${dir === "asc" ? "descending" : "ascending"}`}
            >
              <span className="text-xs font-mono" aria-hidden>{dir === "asc" ? "↑" : "↓"}</span>
            </button>
          </div>
        </section>

        {/* Table */}
        <section>
          {loadError ? (
            <div className="hairline-t pt-12 text-center">
              <h2 className="font-serif text-2xl text-failed mb-2">Failed to load</h2>
              <p className="text-sm text-mute num">{loadError}</p>
            </div>
          ) : loading && !data ? (
            <div className="hairline-t pt-12 text-center text-mute font-mono text-sm">
              loading…
            </div>
          ) : runs.length === 0 ? (
            <div className="hairline-t pt-12 text-center">
              <div className="eyebrow mb-3">EMPTY</div>
              <h2 className="font-serif text-3xl mb-3">No runs found</h2>
              <p className="text-mute text-sm">
                Adjust the filters, or start one with{" "}
                <button
                  type="button"
                  className="quiet-link"
                  onClick={() => setManualOpen(true)}
                >
                  Run now
                </button>
                .
              </p>
            </div>
          ) : (
            <>
              <div>
                <div className="grid grid-cols-12 gap-4 px-2 py-3 hairline-b">
                  <div className="col-span-2 eyebrow">STATUS</div>
                  <div className="col-span-3 eyebrow">RUN</div>
                  <div className="col-span-2 eyebrow">TRIGGER</div>
                  <div className="col-span-2 eyebrow">SLICES</div>
                  <div className="col-span-1 eyebrow text-right">OK / FAIL</div>
                  <div className="col-span-2 eyebrow text-right">CREATED</div>
                </div>
                <ul>
                  {runs.map((run) => {
                    const isLive = LIVE_STATUSES.includes(run.status);
                    return (
                      <li key={run._id} className="hairline-b-soft last:border-b-0">
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => setOpenLogsId(run._id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") setOpenLogsId(run._id);
                          }}
                          className="grid grid-cols-12 gap-4 px-2 py-4 items-center hover:bg-paperRaised/50 transition-colors cursor-pointer"
                        >
                          <div className="col-span-2 flex items-center gap-2">
                            <StatusBadge status={run.status} />
                            {isLive && run.cancel_requested && (
                              <span className="font-mono text-2xs text-warn uppercase tracking-wide-2">
                                canceling
                              </span>
                            )}
                          </div>
                          <div className="col-span-3 num text-xs text-inkSoft truncate" title={run.run_label ?? run.github_run_id ?? undefined}>
                            {run.run_label || run.github_run_id || "—"}
                          </div>
                          <div className="col-span-2">
                            <TriggerBadge trigger={run.trigger} />
                          </div>
                          <div className="col-span-2 num text-sm text-inkSoft">
                            {run.total_slices ?? 0}
                          </div>
                          <div className="col-span-1 num text-sm text-right whitespace-nowrap">
                            <span className="text-success">{run.success_count ?? 0}</span>
                            <span className="text-mute/50"> / </span>
                            <span className="text-failed">{run.failed_count ?? 0}</span>
                          </div>
                          <div className="col-span-2 num text-2xs text-mute text-right flex items-center justify-end gap-3">
                            {isLive && !run.cancel_requested && (
                              <button
                                type="button"
                                className="opacity-40 hover:opacity-100 text-failed transition-opacity"
                                title="cancel this run"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  cancelRun(run._id);
                                }}
                                disabled={cancelingId === run._id}
                              >
                                ✕
                              </button>
                            )}
                            <span>{formatRelative(run.created_at)}</span>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>

              {/* Pagination */}
              <div className="flex items-center justify-between mt-8 pt-6 hairline-t gap-4 flex-wrap">
                <div className="flex items-center gap-6 flex-wrap">
                  <div className="text-sm text-mute num">
                    {total === 0
                      ? "0 runs"
                      : `${(currentPage - 1) * pageSize + 1}–${Math.min(currentPage * pageSize, total)} of ${total}`}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="eyebrow">PER PAGE</span>
                    {PAGE_SIZE_OPTIONS.map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setParams({ pageSize: String(n) })}
                        className={`num text-xs transition-colors ${
                          n === pageSize ? "text-accent border-b border-accent pb-0.5" : "text-mute hover:text-ink"
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
                {totalPages > 1 && (
                  <div className="flex gap-3">
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={currentPage <= 1}
                      onClick={() => setParams({ page: String(currentPage - 1) }, false)}
                    >
                      ← Prev
                    </button>
                    <span className="num text-sm text-mute self-center">
                      {currentPage} / {totalPages}
                    </span>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={currentPage >= totalPages}
                      onClick={() => setParams({ page: String(currentPage + 1) }, false)}
                    >
                      Next →
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Modals */}
      {openLogsId && (
        <ExecutionLogsModal
          executionId={openLogsId}
          onClose={() => setOpenLogsId(null)}
          initialExecution={runs.find((r) => r._id === openLogsId) ?? null}
        />
      )}
      <ManualRunModal
        open={manualOpen}
        onClose={() => setManualOpen(false)}
        defaults={configParams}
        onTriggered={(executionId) => {
          setManualOpen(false);
          // Clear filters to page 1 so the fresh run is visible immediately.
          router.replace("/executions", { scroll: false });
          setOpenLogsId(executionId);
        }}
      />
    </>
  );
}
