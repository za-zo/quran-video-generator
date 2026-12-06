/**
 * GET /api/auto-post/request-logs — paginated Buffer API request log.
 *
 * Query params:
 *   page (default 1)     — 1-based page number
 *   pageSize (default 20) — one of 10 / 20 / 50 / 100
 *   status (optional)     — filter: "success" | "failed" | "all"
 *
 * Every Buffer request made by the webapp (refresh) and by the worker
 * (upload / createPost / status polls) is stored in the
 * `buffer_request_logs` collection with a name, a status and a datetime —
 * this route is the read side of that audit trail. Newest first.
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";

const DEFAULT_PAGE_SIZE = 20;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

function resolvePageSize(raw: string | null): number {
  const n = parseInt(raw ?? "", 10);
  if (PAGE_SIZE_OPTIONS.includes(n)) return n;
  return DEFAULT_PAGE_SIZE;
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10) || 1);
    const pageSize = resolvePageSize(searchParams.get("pageSize"));
    const status = searchParams.get("status");

    const filter: Record<string, unknown> = {};
    if (status === "success" || status === "failed") {
      filter.status = status;
    }

    const db = await getDb();
    const col = db.collection("buffer_request_logs");
    const [total, docs] = await Promise.all([
      col.countDocuments(filter),
      col
        .find(filter)
        .sort({ created_at: -1, _id: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
    ]);

    return NextResponse.json({
      logs: docs.map((d: any) => stringifyIds(d)),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to read request logs" },
      { status: 500 },
    );
  }
}
