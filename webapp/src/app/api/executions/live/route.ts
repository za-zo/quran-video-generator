/**
 * GET /api/executions/live — Server-Sent Events stream of the executions
 * list page.
 *
 * The browser's EventSource connects with the SAME filter params as
 * GET /api/executions (status, trigger, from, to, q, sort, dir, page,
 * pageSize). The server re-runs the query every 2s and pushes a full
 * `snapshot` event whenever anything the table shows changed — new runs,
 * status transitions, counter updates — so the list updates live with
 * zero refresh and zero polling on the client.
 *
 * Event contract:
 *   event: snapshot   data: ExecutionsPageData (runs + counts + autoRun)
 *   : ping comments as keepalive between snapshots
 *
 * The stream ends when the client navigates away (abort) or after
 * MAX_STREAM_MS as a safety net. EventSource reconnects automatically
 * if the connection drops, so a closed stream is seamless.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextRequest } from "next/server";
import { getDb } from "@/lib/mongo";
import {
  fetchExecutionsPage,
  fetchAutoRunSummary,
  fetchAutoPostSummary,
  type ExecutionsQueryInput,
} from "@/lib/executionsQuery";

const POLL_MS = 2_000;
const MAX_STREAM_MS = 60 * 60 * 1_000; // 1h

export async function GET(req: NextRequest) {
  const db = await getDb();

  const sp = req.nextUrl.searchParams;
  const query: ExecutionsQueryInput = {
    status: sp.get("status"),
    trigger: sp.get("trigger"),
    kind: sp.get("kind"),
    from: sp.get("from"),
    to: sp.get("to"),
    q: sp.get("q"),
    sort: sp.get("sort"),
    dir: sp.get("dir"),
    page: sp.get("page"),
    pageSize: sp.get("pageSize"),
  };

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      let lastDigest = "";
      let inFlight = false;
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

      const snapshot = async () => {
        if (closed || inFlight) return;
        inFlight = true;
        try {
          const pageData = await fetchExecutionsPage(db, query);
          const [autoRun, autoPost] = await Promise.all([
            fetchAutoRunSummary(db),
            fetchAutoPostSummary(db),
          ]);
          const payload = { ...pageData, autoRun, autoPost };

          // Digest = everything the table renders. Only push when it changed
          // so idle connections stay silent (keepalive pings only).
          const digest = JSON.stringify(
            payload.runs.map((r: any) => [
              r._id, r.status, r.success_count, r.failed_count,
              r.total_slices, r.cancel_requested,
            ]),
          ) + `|${payload.total}|${JSON.stringify(payload.autoRun)}|${JSON.stringify(payload.autoPost)}`;

          if (digest !== lastDigest) {
            lastDigest = digest;
            send("snapshot", payload);
          } else {
            controller.enqueue(encoder.encode(": ping\n\n"));
          }
        } catch (err) {
          send("error", {
            error: err instanceof Error ? err.message : "stream error",
          });
        } finally {
          inFlight = false;
        }
        if (Date.now() - startedAt > MAX_STREAM_MS) {
          send("bye", { reason: "max stream duration" });
          close();
        }
      };

      const timer = setInterval(snapshot, POLL_MS);
      req.signal.addEventListener("abort", close);

      await snapshot(); // immediate first snapshot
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
