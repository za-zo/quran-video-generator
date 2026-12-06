/**
 * GET    /api/captions/[id] — fetch one caption
 * PUT    /api/captions/[id] — update name / text
 * DELETE /api/captions/[id] — delete the caption
 *
 * Deleting a caption that is referenced by the auto-post config
 * (selected_caption_ids) is allowed: the worker simply draws from the
 * remaining selected captions, and when none are left it stops posting
 * with a clear error (no caption = no post, by design).
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";

const MAX_CAPTION_TEXT = 2200;
const MAX_CAPTION_NAME = 120;

type Ctx = { params: { id: string } };

function parseId(id: string): ObjectId | null {
  try {
    return new ObjectId(id);
  } catch {
    return null;
  }
}

export async function GET(_req: NextRequest, { params }: Ctx) {
  const oid = parseId(params.id);
  if (!oid) return NextResponse.json({ error: "invalid id" }, { status: 400 });
  const db = await getDb();
  const doc = await db.collection("captions").findOne({ _id: oid });
  if (!doc) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ caption: stringifyIds(doc) });
}

export async function PUT(req: NextRequest, { params }: Ctx) {
  const oid = parseId(params.id);
  if (!oid) return NextResponse.json({ error: "invalid id" }, { status: 400 });

  const body = await req.json().catch(() => ({}));
  const update: Record<string, unknown> = {};

  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) {
      return NextResponse.json({ error: "name cannot be empty" }, { status: 400 });
    }
    if (name.length > MAX_CAPTION_NAME) {
      return NextResponse.json(
        { error: `name must be ${MAX_CAPTION_NAME} characters or fewer` },
        { status: 400 },
      );
    }
    update.name = name;
  }
  if (body.text !== undefined) {
    const text = String(body.text).trim();
    if (!text) {
      return NextResponse.json({ error: "text cannot be empty" }, { status: 400 });
    }
    if (text.length > MAX_CAPTION_TEXT) {
      return NextResponse.json(
        { error: `text must be ${MAX_CAPTION_TEXT} characters or fewer` },
        { status: 400 },
      );
    }
    update.text = text;
  }

  if (Object.keys(update).length === 0) {
    return NextResponse.json({ error: "no fields to update" }, { status: 400 });
  }
  update.updated_at = new Date();

  const db = await getDb();

  // Pre-flight duplicate-name check (clean 409 instead of an index error).
  if (update.name !== undefined) {
    const dup = await db
      .collection("captions")
      .findOne({ name: update.name, _id: { $ne: oid } });
    if (dup) {
      return NextResponse.json(
        { error: `a caption named '${update.name}' already exists` },
        { status: 409 },
      );
    }
  }

  const res = await db
    .collection("captions")
    .findOneAndUpdate({ _id: oid }, { $set: update }, { returnDocument: "after" });
  if (!res) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ caption: stringifyIds(res) });
}

export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const oid = parseId(params.id);
  if (!oid) return NextResponse.json({ error: "invalid id" }, { status: 400 });

  const db = await getDb();
  const res = await db.collection("captions").deleteOne({ _id: oid });
  if (res.deletedCount === 0) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
