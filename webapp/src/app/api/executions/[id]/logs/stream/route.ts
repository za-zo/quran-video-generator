/**
 * GET /api/executions/[id]/logs/stream — SSE stream of one execution's
 * live logs + status. Powers the logs popup:
 *
 *   - opens while the run is queued/running → lines stream in as the
 *     pipeline writes them (the worker flushes to MongoDB every ~1.5s);
 *   - status transitions (queued → running → success/failed/…) are
 *     pushed as `status` events, including the slice counters;
 *   - when the run reaches a final state and the log tail is stable,
 *     a `done` event is sent and the stream closes.
 *
 * Event contract (client uses EventSource with addEventListener):
 *   event: init   data: { execution, lines, lineCount, truncated, note, hasLogs }
 *   event: lines  data: { lines, lineCount }        (new tail since last)
 *   event: status data: { execution }               (any doc change)
 *   event: done   data: { execution, lines, lineCount, truncated }
 *
 * On reconnect (EventSource retries automatically) the client receives a
 * fresh `init`, so no lines are ever lost across reconnects.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextRequest } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";

const POLL_MS = 1_500;
const FINAL_STATUSES = ["success", "failed", "partial", "canceled"];
const MAX_STREAM_MS = 2 * 60 * 60 * 1_000; // 2h safety cap
/** Final state must keep the stream open this many stable polls so
 * trailing log flushes (the worker's exit line) are not missed. */
const FINAL_SETTLE_POLLS = 3;

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  let oid: ObjectId;
  try {
    oid = new ObjectId(params.id);
  } catch {
    return new Response("invalid id", { status: 400 });
  }

  const db = await getDb();
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      let sentLines = 0;
      let lastExecutionDigest = "";
      let finalSettleCount = 0;
      const startedAt = Date.now();

      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          close();
        }
      };

      const tick = async () => {
        if (closed) return;
        try {
          const [execution, logDoc] = await Promise.all([
            db.collection("executions").findOne({ _id: oid }),
            db.collection("execution_logs").findOne({ _id: oid }),
          ]);
          if (!execution) {
            send("error", { error: "execution not found" });
            close();
            return;
          }

          const lines: string[] = (logDoc?.lines as string[] | undefined) ?? [];
          const lineCount = (logDoc?.line_count as number | undefined) ?? lines.length;

          // Push only the new tail since the last event.
          if (lines.length > sentLines) {
            const tail = lines.slice(sentLines);
            sentLines = lines.length;
            send("lines", { lines: tail, lineCount });
          } else if (sentLines === 0 && !logDoc) {
            // nothing yet (queued run, log doc created on first flush)
          }

          // Push status/counter transitions.
          const digest = JSON.stringify([
            execution.status,
            execution.success_count,
            execution.failed_count,
            execution.total_slices,
            execution.completed_at,
            execution.cancel_requested,
            execution.error_message,
          ]);
          if (digest !== lastExecutionDigest) {
            lastExecutionDigest = digest;
            send("status", { execution: stringifyIds(execution) });
          }

          // Close shortly after the run finalized (trailing flushes done).
          if ((FINAL_STATUSES as string[]).includes(execution.status)) {
            finalSettleCount += 1;
            if (finalSettleCount >= FINAL_SETTLE_POLLS) {
              send("done", {
                execution: stringifyIds(execution),
                lines: lines.slice(sentLines),
                lineCount,
                truncated: Boolean(logDoc?.truncated),
              });
              close();
              return;
            }
          }
        } catch (err) {
          send("error", {
            error: err instanceof Error ? err.message : "stream error",
          });
        }
        if (Date.now() - startedAt > MAX_STREAM_MS) {
          send("bye", { reason: "max stream duration" });
          close();
        }
      };

      const timer = setInterval(tick, POLL_MS);
      req.signal.addEventListener("abort", close);

      // Immediate initial event with everything we have right now.
      try {
        const [execution, logDoc] = await Promise.all([
          db.collection("executions").findOne({ _id: oid }),
          db.collection("execution_logs").findOne({ _id: oid }),
        ]);
        if (!execution) {
          send("error", { error: "execution not found" });
          close();
          return;
        }
        const lines: string[] = (logDoc?.lines as string[] | undefined) ?? [];
        sentLines = lines.length;
        lastExecutionDigest = JSON.stringify([
          execution.status,
          execution.success_count,
          execution.failed_count,
          execution.total_slices,
          execution.completed_at,
          execution.cancel_requested,
          execution.error_message,
        ]);
        send("init", {
          execution: stringifyIds(execution),
          lines,
          lineCount: (logDoc?.line_count as number | undefined) ?? lines.length,
          truncated: Boolean(logDoc?.truncated),
          note: logDoc?.note ?? null,
          hasLogs: !!logDoc,
        });
      } catch (err) {
        send("error", {
          error: err instanceof Error ? err.message : "stream error",
        });
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
