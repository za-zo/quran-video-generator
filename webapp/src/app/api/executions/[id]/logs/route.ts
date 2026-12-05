/**
 * GET /api/executions/[id]/logs — fetch an execution's captured logs
 * (initial load for the logs popup; the live popup then subscribes to
 * /api/executions/[id]/logs/stream).
 *
 * Response: { execution, logs, hasLogs }
 *   execution — the execution run doc (status, counters, params…)
 *   logs      — { lines, lineCount, truncated, note } | null
 *   hasLogs   — false for legacy GitHub Actions runs (no captured logs)
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";

type Ctx = { params: { id: string } };

export async function GET(_req: NextRequest, { params }: Ctx) {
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

    const logDoc = await db.collection("execution_logs").findOne({ _id: oid });
    return NextResponse.json({
      execution: stringifyIds(execution),
      logs: logDoc
        ? {
            lines: logDoc.lines ?? [],
            lineCount: logDoc.line_count ?? (logDoc.lines ?? []).length,
            truncated: Boolean(logDoc.truncated),
            note: logDoc.note ?? null,
          }
        : null,
      hasLogs: !!logDoc,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to read logs" },
      { status: 500 },
    );
  }
}
