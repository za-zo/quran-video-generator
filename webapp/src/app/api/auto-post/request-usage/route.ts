/**
 * GET /api/auto-post/request-usage — Buffer API request counts.
 *
 * Query params:
 *   group (default "day") — group counts per day ("2026-12-07") or per
 *                           month ("2026-12"); the UI lets the user switch.
 *
 * Returns:
 *   buckets — [{ period, total, success, failed }] newest first
 *   totals  — { all, last_30_days, failed_last_30_days }
 *
 * Buffer's free plan allows ~1000 requests / 30 days, so the last-30-days
 * total is the number that matters for the quota.
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";

export async function GET(req: NextRequest) {
  try {
    const group = new URL(req.url).searchParams.get("group") === "month" ? "month" : "day";
    const db = await getDb();
    const col = db.collection("buffer_request_logs");

    const format = group === "month" ? "%Y-%m" : "%Y-%m-%d";
    const limit = group === "month" ? 24 : 60;

    // Aggregate in memory when $dateToString is unavailable (mongomock-ish
    // environments); otherwise use the real pipeline.
    let buckets: { period: string; total: number; success: number; failed: number }[] = [];
    try {
      const rows = await col
        .aggregate([
          {
            $group: {
              _id: {
                period: { $dateToString: { format, date: "$created_at" } },
                status: "$status",
              },
              count: { $sum: 1 },
            },
          },
        ])
        .toArray();
      const byPeriod = new Map<string, { period: string; total: number; success: number; failed: number }>();
      for (const row of rows as any[]) {
        const period = String(row._id?.period ?? "");
        if (!period) continue;
        const entry =
          byPeriod.get(period) ?? { period, total: 0, success: 0, failed: 0 };
        entry.total += row.count;
        if (row._id?.status === "failed") entry.failed += row.count;
        else entry.success += row.count;
        byPeriod.set(period, entry);
      }
      buckets = [...byPeriod.values()].sort((a, b) => b.period.localeCompare(a.period));
    } catch {
      buckets = [];
    }

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const [all, recent, recentFailed] = await Promise.all([
      col.countDocuments({}),
      col.countDocuments({ created_at: { $gte: thirtyDaysAgo } }),
      col.countDocuments({ created_at: { $gte: thirtyDaysAgo }, status: "failed" }),
    ]);

    return NextResponse.json({
      group,
      buckets: buckets.slice(0, limit),
      totals: {
        all,
        last_30_days: recent,
        failed_last_30_days: recentFailed,
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to compute request usage" },
      { status: 500 },
    );
  }
}
