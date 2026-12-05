/**
 * POST /api/executions/[id]/cancel — request cancellation of a queued or
 * running execution.
 *
 * Sets `cancel_requested: true`; the background worker sees it within a
 * few seconds and sends SIGTERM to the pipeline process group. The
 * pipeline's own signal handler marks the run + its pending slices as
 * canceled (see main.py), so cancellation is graceful: the current clip
 * finishes its bookkeeping and everything ends up consistent.
 *
 * Runs that are already final are a no-op (200 with the current status).
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";

const CANCELABLE = ["queued", "starting", "running"];

export async function POST(_req: NextRequest, { params }: { params: { id: string } }) {
  let oid: ObjectId;
  try {
    oid = new ObjectId(params.id);
  } catch {
    return NextResponse.json({ error: "invalid id" }, { status: 400 });
  }

  try {
    const db = await getDb();
    const execution = await db.collection("executions").findOne({ _id: oid });
    if (!execution) {
      return NextResponse.json({ error: "execution not found" }, { status: 404 });
    }
    if (!CANCELABLE.includes(execution.status)) {
      return NextResponse.json({
        execution: stringifyIds(execution),
        message: "run already finished — nothing to cancel",
      });
    }

    // Queue-side cancel: the worker clears the flag when it acts on it.
    await db
      .collection("executions")
      .updateOne({ _id: oid }, { $set: { cancel_requested: true } });

    const updated = await db.collection("executions").findOne({ _id: oid });
    return NextResponse.json({
      execution: stringifyIds(updated),
      message: "cancel requested — the run will stop within a few seconds",
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to cancel run" },
      { status: 500 },
    );
  }
}
