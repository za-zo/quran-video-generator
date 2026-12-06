/**
 * POST /api/auto-post/run-now — trigger a manual Buffer post (queued
 * immediately).
 *
 * Body: { platform?: "random"|"tiktok"|"instagram"|"facebook",
 *         caption?: string,
 *         post_mode?: "now"|"queue"|"draft" }
 *
 * Omitted/empty fields fall back to the auto-post config defaults. The
 * route inserts an execution doc with kind "post" and status "queued";
 * the poster lane of the background worker picks it up within a few
 * seconds (it polls MongoDB). If the worker is offline the post stays
 * queued and executes as soon as it comes back.
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongo";
import {
  stringifyIds,
  PLATFORM_TARGETS,
  POST_MODES,
  type AutoPostConfigRaw,
} from "@/lib/types";

function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function randSuffix(): string {
  return Math.random().toString(16).slice(2, 6);
}

export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const fieldErrors: Record<string, string> = {};

  let platform: string | null = null;
  if (body?.platform && body.platform !== "") {
    platform = String(body.platform);
    if (!(PLATFORM_TARGETS as readonly string[]).includes(platform)) {
      fieldErrors.platform = `platform must be one of: ${PLATFORM_TARGETS.join(", ")}`;
      platform = null;
    }
  }

  let caption: string | null = null;
  if (body?.caption !== undefined && body.caption !== null) {
    caption = String(body.caption ?? "");
    if (caption.length > 2200) {
      fieldErrors.caption = "caption must be 2200 characters or fewer";
      caption = null;
    }
  }

  let postMode: string | null = null;
  if (body?.post_mode && body.post_mode !== "") {
    postMode = String(body.post_mode);
    if (!(POST_MODES as readonly string[]).includes(postMode)) {
      fieldErrors.post_mode = `post mode must be one of: ${POST_MODES.join(", ")}`;
      postMode = null;
    }
  }
  // Direct publishing only — normalize a legacy queue/draft value (and the
  // config fallback below) so a manual post always goes live immediately
  // (shareNow), never queued or saved as a draft.
  if (postMode !== "now") postMode = "now";

  if (Object.keys(fieldErrors).length > 0) {
    return NextResponse.json(
      { error: "validation failed", fieldErrors },
      { status: 400 },
    );
  }

  try {
    const db = await getDb();

    // Config defaults for anything the request omitted.
    const cfg = await db
      .collection<AutoPostConfigRaw>("autopost_config")
      .findOne({ _id: "global" });
    const platformFinal = platform || String(cfg?.platform_target || "random");
    const captionFinal = (caption ?? String(cfg?.caption ?? "")) as string;
    // Direct publishing: always shareNow (postMode was normalized above).
    const modeFinal = "now";

    const oid = new ObjectId();
    const now = new Date();
    const label = `post-manual-${nowStamp()}-${randSuffix()}`;

    const doc = {
      _id: oid,
      kind: "post" as const,
      status: "queued" as const,
      trigger: "manual" as const,
      run_label: label,
      github_run_id: label,
      params: {
        platform: platformFinal,
        caption: captionFinal,
        post_mode: modeFinal,
      },
      created_at: now,
      started_at: null,
      completed_at: null,
      success_count: 0,
      failed_count: 0,
      total_slices: 0,
      cancel_requested: false,
      pid: null,
      heartbeat_at: null,
    };
    await db.collection("executions").insertOne(doc);

    // Initial log doc so the popup has something to show immediately.
    const ts = now.toTimeString().slice(0, 8);
    await db.collection("execution_logs").insertOne({
      _id: oid,
      execution_id: oid,
      lines: [`${ts}  [webapp] manual post requested via the webapp`],
      line_count: 1,
      truncated: false,
      created_at: now,
      updated_at: now,
    });

    return NextResponse.json({ execution: stringifyIds(doc) }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to trigger post" },
      { status: 500 },
    );
  }
}
