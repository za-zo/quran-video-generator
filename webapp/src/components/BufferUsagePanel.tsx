"use client";

/**
 * BufferUsagePanel — Buffer API quota visibility (client section).
 *
 * Two panels:
 *   1. USAGE — total request counts per day or per month (the user toggles
 *      between the two), plus the last-30-days total — the number that
 *      matters against Buffer's free-plan quota (~1000 requests / 30 days).
 *   2. REQUEST LOG — the complete per-request audit trail (name, datetime,
 *      status), paginated, with a status filter. Every request made by the
 *      webapp (refresh) and by the worker (upload / createPost / polls)
 *      shows up here.
 *
 * Data comes from /api/auto-post/request-usage and
 * /api/auto-post/request-logs — both read MongoDB only, never Buffer.
 */

import { useCallback, useEffect, useState } from "react";
import { formatTimestamp } from "@/lib/format";

type UsageBucket = { period: string; total: number; success: number; failed: number };
type UsageData = {
  buckets: UsageBucket[];
  totals: { all: number; last_30_days: number; failed_last_30_days: number };
};
type LogDoc = { _id: string; name: string; status: string; detail?: string; created_at: string };

const PAGE_SIZE = 20;

export function BufferUsagePanel() {
  const [group, setGroup] = useState<"day" | "month">("day");
  const [usage, setUsage] = useState<UsageData | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);

  const [logs, setLogs] = useState<LogDoc[]>([]);
  const [logsTotal, setLogsTotal] = useState(0);
  const [logsPage, setLogsPage] = useState(1);
  const [logsStatus, setLogsStatus] = useState<"all" | "success" | "failed">("all");
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);

  const loadUsage = useCallback(async (g: "day" | "month") => {
    try {
      const res = await fetch(`/api/auto-post/request-usage?group=${g}`, {
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      setUsage(data);
      setUsageError(null);
    } catch (e) {
      setUsageError(e instanceof Error ? e.message : "failed to load usage");
    }
  }, []);

  const loadLogs = useCallback(
    async (page: number, status: "all" | "success" | "failed") => {
      setLogsLoading(true);
      try {
        const params = new URLSearchParams({
          page: String(page),
          pageSize: String(PAGE_SIZE),
        });
        if (status !== "all") params.set("status", status);
        const res = await fetch(`/api/auto-post/request-logs?${params.toString()}`, {
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
        setLogs(Array.isArray(data.logs) ? data.logs : []);
        setLogsTotal(Number(data.total ?? 0));
        setLogsError(null);
      } catch (e) {
        setLogsError(e instanceof Error ? e.message : "failed to load logs");
      } finally {
        setLogsLoading(false);
      }
    },
    [],
  );

  // Usage loads on mount and whenever the grouping changes; it is also
  // refreshed periodically so live posts show up.
  useEffect(() => {
    loadUsage(group);
    const t = setInterval(() => loadUsage(group), 30_000);
    return () => clearInterval(t);
  }, [group, loadUsage]);

  // Logs load when the section is open (or its page / filter changes).
  useEffect(() => {
    if (!logsOpen) return;
    loadLogs(logsPage, logsStatus);
  }, [logsOpen, logsPage, logsStatus, loadLogs]);

  const totalPages = Math.max(1, Math.ceil(logsTotal / PAGE_SIZE));
  const maxBucket = Math.max(1, ...(usage?.buckets ?? []).map((b) => b.total));

  return (
    <div className="space-y-12">
      {/* --- Usage per day / month ------------------------------------------- */}
      <section>
        <div className="hairline-b pb-3 mb-6 flex items-baseline justify-between gap-4 flex-wrap">
          <div className="eyebrow">BUFFER API USAGE</div>
          <div className="flex items-center gap-1" role="group" aria-label="Grouping">
            {(["day", "month"] as const).map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => setGroup(g)}
                className={`text-2xs uppercase tracking-wide-2 font-mono px-3 py-1 transition-colors ${
                  group === g
                    ? "text-accent border-b border-accent"
                    : "text-mute hover:text-ink"
                }`}
              >
                per {g}
              </button>
            ))}
          </div>
        </div>

        {usageError ? (
          <p className="text-sm text-failed font-mono">{usageError}</p>
        ) : !usage ? (
          <p className="text-sm text-mute italic">loading…</p>
        ) : (
          <>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-8 mb-8">
              <div className="hairline-t pt-4">
                <div className="eyebrow mb-3">LAST 30 DAYS</div>
                <div className="num text-2xl">
                  <span className="text-ink">{usage.totals.last_30_days}</span>
                  <span className="text-mute/50 text-lg"> / 1000</span>
                </div>
                <p className="text-2xs text-mute mt-1">
                  free-plan quota window (incl. {usage.totals.failed_last_30_days} failed)
                </p>
              </div>
              <div className="hairline-t pt-4">
                <div className="eyebrow mb-3">ALL TIME</div>
                <div className="num text-2xl text-ink">{usage.totals.all}</div>
                <p className="text-2xs text-mute mt-1">requests recorded since day one</p>
              </div>
              <div className="hairline-t pt-4 hidden md:block">
                <div className="eyebrow mb-3">COST PER POST</div>
                <div className="num text-2xl text-success">~2</div>
                <p className="text-2xs text-mute mt-1">
                  upload + createPost — account info is cached, not re-fetched
                </p>
              </div>
            </div>

            {usage.buckets.length === 0 ? (
              <p className="text-sm text-mute italic">
                No request recorded yet — usage appears here after the first refresh or post.
              </p>
            ) : (
              <ul className="space-y-1">
                {usage.buckets.map((b) => (
                  <li key={b.period} className="flex items-center gap-4">
                    <span className="num text-2xs text-mute w-24 shrink-0">
                      {group === "day" ? b.period.slice(5) : b.period}
                    </span>
                    <span className="flex-1 h-4 bg-paperSoft relative overflow-hidden" aria-hidden>
                      <span
                        className="absolute inset-y-0 left-0 bg-accent/70"
                        style={{ width: `${(b.total / maxBucket) * 100}%` }}
                      />
                    </span>
                    <span className="num text-2xs text-ink w-8 text-right shrink-0">
                      {b.total}
                    </span>
                    {b.failed > 0 && (
                      <span
                        className="num text-2xs text-failed w-16 text-right shrink-0"
                        title="failed requests"
                      >
                        {b.failed} failed
                      </span>
                    )}
                    {b.failed === 0 && <span className="w-16 shrink-0" />}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      {/* --- Request log ------------------------------------------------------ */}
      <section>
        <div className="hairline-b pb-3 mb-6 flex items-baseline justify-between gap-4 flex-wrap">
          <div className="eyebrow">BUFFER REQUEST LOG</div>
          <button
            type="button"
            className="quiet-link text-xs font-mono uppercase tracking-wide-2"
            onClick={() => {
              setLogsPage(1);
              setLogsOpen((o) => !o);
            }}
          >
            {logsOpen ? "hide request log" : "open request log →"}
          </button>
        </div>

        {!logsOpen ? (
          <p className="text-sm text-mute">
            Every Buffer API request is recorded with its name, datetime and
            status — open the log to audit exactly what consumes the quota.
          </p>
        ) : (
          <>
            <div className="flex items-center gap-4 mb-4 flex-wrap">
              {(["all", "success", "failed"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    setLogsStatus(s);
                    setLogsPage(1);
                  }}
                  className={`text-2xs uppercase tracking-wide-2 font-mono px-3 py-1 transition-colors ${
                    logsStatus === s
                      ? "text-accent border-b border-accent"
                      : "text-mute hover:text-ink"
                  }`}
                >
                  {s}
                </button>
              ))}
              <span className="num text-2xs text-mute ml-auto">
                {logsTotal} request{logsTotal === 1 ? "" : "s"}
              </span>
            </div>

            {logsError ? (
              <p className="text-sm text-failed font-mono">{logsError}</p>
            ) : logsLoading && logs.length === 0 ? (
              <p className="text-sm text-mute italic">loading…</p>
            ) : logs.length === 0 ? (
              <p className="text-sm text-mute italic">
                No request recorded yet{logsStatus !== "all" ? ` with status "${logsStatus}"` : ""}.
              </p>
            ) : (
              <>
                <ul>
                  {logs.map((l) => (
                    <li
                      key={l._id}
                      className="hairline-b-soft last:border-b-0 grid grid-cols-12 gap-3 px-2 py-3 items-center"
                    >
                      <div className="col-span-12 sm:col-span-2 num text-2xs text-mute">
                        {formatTimestamp(l.created_at)}
                      </div>
                      <div className="col-span-12 sm:col-span-7 text-sm text-inkSoft truncate min-w-0">
                        <span title={l.detail || l.name}>{l.name}</span>
                      </div>
                      <div className="col-span-12 sm:col-span-3 flex sm:justify-end items-center gap-2">
                        <span
                          className={`num text-2xs uppercase tracking-wide-2 ${
                            l.status === "success" ? "text-success" : "text-failed"
                          }`}
                        >
                          {l.status === "success" ? "●" : "●"} {l.status}
                        </span>
                      </div>
                      {l.status === "failed" && l.detail && (
                        <p className="col-span-12 text-2xs text-failed/80 font-mono truncate">
                          {l.detail}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>

                {totalPages > 1 && (
                  <div className="flex items-center justify-between mt-6 pt-4 hairline-t">
                    <span className="num text-2xs text-mute">
                      page {logsPage} of {totalPages}
                    </span>
                    <div className="flex gap-3">
                      {logsPage > 1 && (
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => setLogsPage((p) => p - 1)}
                        >
                          ← Prev
                        </button>
                      )}
                      {logsPage < totalPages && (
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => setLogsPage((p) => p + 1)}
                        >
                          Next →
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}
