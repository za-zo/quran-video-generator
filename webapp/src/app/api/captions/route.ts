/**
 * GET  /api/captions — list captions (search + sort + pagination).
 * POST /api/captions — create a caption { name, text }.
 *
 * The caption library backs the auto-post worker: each published video
 * carries one caption (least-used policy, see worker/poster.py). A caption
 * has a unique name and the text used as the post text (placeholders
 * {{audio_name}} / {{video_url}} are resolved at post time). usage_count is
 * incremented per published post and shown next to each caption.
 *
 * Query params (GET):
 *   page / pageSize — pagination (pageSize one of 10/20/50/100, default 10)
 *   sort            — name | usage | last_used | created | text (default created)
 *   dir             — asc | desc (default desc for created, asc otherwise)
 *   search          — case-insensitive match on name OR text
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";

const DEFAULT_PAGE_SIZE = 10;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const MAX_CAPTION_TEXT = 2200;
const MAX_CAPTION_NAME = 120;

function resolvePageSize(raw: string | null): number {
  const n = parseInt(raw ?? "", 10);
  if (PAGE_SIZE_OPTIONS.includes(n)) return n;
  return DEFAULT_PAGE_SIZE;
}

const SORTS: Record<string, { field: string; defaultDir: "asc" | "desc" }> = {
  name: { field: "name", defaultDir: "asc" },
  usage: { field: "usage_count", defaultDir: "asc" },
  last_used: { field: "last_used_at", defaultDir: "desc" },
  created: { field: "created_at", defaultDir: "desc" },
  text: { field: "text", defaultDir: "asc" },
};

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10) || 1);
    const pageSize = resolvePageSize(searchParams.get("pageSize"));
    const search = (searchParams.get("search") ?? "").trim();
    const sortKey = searchParams.get("sort") ?? "created";

    const sort = SORTS[sortKey] ?? SORTS.created;
    let dir: "asc" | "desc" = searchParams.get("dir") === "asc" ? "asc" : "desc";
    if (searchParams.get("dir") !== "asc" && searchParams.get("dir") !== "desc") {
      dir = sort.defaultDir;
    }

    const filter: Record<string, unknown> = {};
    if (search) {
      // Escape regex metacharacters so a user searching "a.b" matches a dot.
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { name: { $regex: safe, $options: "i" } },
        { text: { $regex: safe, $options: "i" } },
      ];
    }

    const db = await getDb();
    const col = db.collection("captions");
    const [total, docs] = await Promise.all([
      col.countDocuments(filter),
      col
        .find(filter)
        .sort({ [sort.field]: dir === "asc" ? 1 : -1, _id: 1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
    ]);

    return NextResponse.json({
      captions: docs.map((d: any) => stringifyIds(d)),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to list captions" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const name = String(body?.name ?? "").trim();
  const text = String(body?.text ?? "").trim();

  if (!name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }
  if (name.length > MAX_CAPTION_NAME) {
    return NextResponse.json(
      { error: `name must be ${MAX_CAPTION_NAME} characters or fewer` },
      { status: 400 },
    );
  }
  if (!text) {
    return NextResponse.json({ error: "text is required" }, { status: 400 });
  }
  if (text.length > MAX_CAPTION_TEXT) {
    return NextResponse.json(
      { error: `text must be ${MAX_CAPTION_TEXT} characters or fewer` },
      { status: 400 },
    );
  }

  const db = await getDb();
  const existing = await db.collection("captions").findOne({ name });
  if (existing) {
    return NextResponse.json(
      { error: `a caption named '${name}' already exists` },
      { status: 409 },
    );
  }

  const doc = {
    name,
    text,
    usage_count: 0,
    last_used_at: null,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const res = await db.collection("captions").insertOne(doc);
  const inserted = await db.collection("captions").findOne({ _id: res.insertedId });
  return NextResponse.json({ caption: stringifyIds(inserted) }, { status: 201 });
}
