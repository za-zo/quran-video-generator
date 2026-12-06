/**
 * GET  /api/categories  — list categories (search + sort + pagination,
 *                         with per-category posting stats)
 * POST /api/categories  — create a new category
 *
 * Categories back two different consumers:
 *   - the /categories page (counts of source videos);
 *   - the Auto Post category pickers (config + the manual post popup),
 *     which need the POSTING stats: `posted_count` (how many videos from
 *     that category were already published — the number the worker's
 *     least-posted rotation minimizes) and `available_count` (how many
 *     eligible unposted videos it still holds).
 *
 * Query params (GET, all optional — without them the route behaves exactly
 * like before: every category sorted by insertion order):
 *   page / pageSize — pagination (pageSize 10/20/50/100). Without BOTH of
 *                     these params every category is returned on one page
 *                     (the historical behaviour);
 *   sort            — name | posted | available | usage | created
 *                     (default: insertion order, as before)
 *   dir             — asc | desc
 *   search          — case-insensitive match on name
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";

const DEFAULT_PAGE_SIZE = 10;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const MAX_CATEGORIES_SCAN = 1000;

/** Slices already published to a Buffer channel (the "usage" for rotation). */
const POSTED_FILTER = { posted_in: { $nin: [null, ""] } };

/** Slices eligible for the next post (mirrors worker/poster.py). */
const ELIGIBLE_FILTER = {
  status: "success",
  output: { $ne: null },
  bad_result: { $ne: true },
  post_claim: { $exists: false },
  $or: [
    { posted_in: { $exists: false } },
    { posted_in: null },
    { posted_in: "" },
  ],
};

function resolvePageSize(raw: string | null): number {
  const n = parseInt(raw ?? "", 10);
  if (PAGE_SIZE_OPTIONS.includes(n)) return n;
  return DEFAULT_PAGE_SIZE;
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const search = (searchParams.get("search") ?? "").trim();
    const sortKey = searchParams.get("sort") ?? "";
    const paginated =
      searchParams.has("page") || searchParams.has("pageSize");
    const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10) || 1);
    // Without pagination params: every category on a single page (the
    // historical contract of this endpoint).
    const pageSize = paginated
      ? resolvePageSize(searchParams.get("pageSize"))
      : MAX_CATEGORIES_SCAN;

    const filter: Record<string, unknown> = {};
    if (search) {
      // Escape regex metacharacters so a user searching "a.b" matches a dot.
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.name = { $regex: safe, $options: "i" };
    }

    const db = await getDb();

    // Categories are few (tens, not thousands): fetch the matching docs and
    // compute / sort / paginate them in JS — one small read per collection
    // instead of three aggregation pipelines.
    const cats = await db
      .collection("categories")
      .find(filter)
      .limit(MAX_CATEGORIES_SCAN)
      .toArray();

    // Per-category counts, in one pass each.
    const videoCounts = new Map<string, number>();
    for (const d of await db
      .collection("videos")
      .find({}, { projection: { category_id: 1 } })
      .limit(100000)
      .toArray()) {
      const k = String((d as any).category_id ?? "");
      if (k) videoCounts.set(k, (videoCounts.get(k) ?? 0) + 1);
    }

    const postedCounts = new Map<string, number>();
    for (const d of await db
      .collection("execution_slices")
      .find(POSTED_FILTER, { projection: { selected_category_id: 1 } })
      .limit(100000)
      .toArray()) {
      const k = String((d as any).selected_category_id ?? "");
      postedCounts.set(k, (postedCounts.get(k) ?? 0) + 1);
    }

    const availableCounts = new Map<string, number>();
    for (const d of await db
      .collection("execution_slices")
      .find(ELIGIBLE_FILTER, { projection: { selected_category_id: 1 } })
      .limit(100000)
      .toArray()) {
      const k = String((d as any).selected_category_id ?? "");
      availableCounts.set(k, (availableCounts.get(k) ?? 0) + 1);
    }

    const rows = cats.map((c: any) => ({
      ...stringifyIds(c),
      video_count: videoCounts.get(String(c._id)) ?? 0,
      posted_count: postedCounts.get(String(c._id)) ?? 0,
      available_count: availableCounts.get(String(c._id)) ?? 0,
    }));

    const dir: "asc" | "desc" =
      searchParams.get("dir") === "desc"
        ? "desc"
        : searchParams.get("dir") === "asc"
          ? "asc"
          : "asc";
    const sign = dir === "desc" ? -1 : 1;
    const sorters: Record<string, (a: any, b: any) => number> = {
      name: (a, b) => a.name.localeCompare(b.name) * sign,
      posted: (a, b) => (a.posted_count - b.posted_count) * sign || a.name.localeCompare(b.name),
      available: (a, b) =>
        (b.available_count - a.available_count) * sign || a.name.localeCompare(b.name),
      usage: (a, b) => (a.usage_count - b.usage_count) * sign || a.name.localeCompare(b.name),
      created: (a, b) => (a.created_at > b.created_at ? 1 : -1) * sign,
    };
    if (sorters[sortKey]) rows.sort(sorters[sortKey]);

    const total = rows.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const clampedPage = Math.min(page, totalPages);
    const paged = paginated
      ? rows.slice((clampedPage - 1) * pageSize, clampedPage * pageSize)
      : rows;

    return NextResponse.json({
      categories: paged,
      total,
      page: clampedPage,
      pageSize,
      totalPages,
      uncategorized: {
        posted_count: postedCounts.get("") ?? 0,
        available_count: availableCounts.get("") ?? 0,
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to list categories" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const name = (body.name ?? "").toString().trim();
  if (!name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }

  const db = await getDb();
  const existing = await db.collection("categories").findOne({ name });
  if (existing) {
    return NextResponse.json(
      { error: `a category named '${name}' already exists` },
      { status: 409 },
    );
  }

  const doc = {
    name,
    usage_count: 0,
    last_used_at: null,
    created_at: new Date(),
  };
  const res = await db.collection("categories").insertOne(doc);
  const inserted = await db.collection("categories").findOne({ _id: res.insertedId });
  return NextResponse.json({ category: stringifyIds(inserted) }, { status: 201 });
}
