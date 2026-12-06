/**
 * POST /api/auto-post/run-now — trigger a manual Buffer post (queued
 * immediately).
 *
 * Body: { platform?: "" | "random" | <cached channel id>,
 *         caption?: string }
 *
 *   platform — "" (empty) = use the config default; "random" = the
 *              least-posted platform; otherwise the id of a channel cached
 *              from Buffer (validated against the cache — no API request).
 *   caption  — optional manual override text. Empty/omitted = the config
 *              caption policy applies (random least-used / selected set),
 *              resolved by the worker at post time.
 *
 * The post is ALWAYS published directly on the page (Buffer shareNow).
 * The route inserts an execution doc with kind "post" and status
 * "queued"; the poster lane of the background worker picks it up within a
 * few seconds (it polls MongoDB). If the worker is offline the post stays
 * queued and executes as soon as it comes back.
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongo";
import { stringifyIds, type AutoPostConfigRaw, type BufferAccountRaw } from "@/lib/types";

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

  // Optional caption override (empty = config caption policy applies).
  let caption: string | null = null;
  if (body?.caption !== undefined && body?.caption !== null) {
    caption = String(body.caption ?? "");
    if (caption.length > 2200) {
      fieldErrors.caption = "caption must be 2200 characters or fewer";
      caption = null;
    }
  }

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

    // Platform: "" → config default; "random" → random; channel id → that
    // channel (validated against the cached Buffer account — zero quota).
    let platformFinal = "";
    const rawPlatform = body?.platform;
    if (rawPlatform !== undefined && rawPlatform !== null && String(rawPlatform) !== "") {
      const p = String(rawPlatform);
      if (p === "random") {
        platformFinal = "random";
      } else {
        const cached = await db
          .collection<BufferAccountRaw>("buffer_account")
          .findOne({ _id: "global" });
        const channels: any[] = (cached?.channels as any[]) ?? [];
        const match = channels.find((c) => String(c.id) === p && c.supported);
        if (!match) {
          fieldErrors.platform =
            channels.length === 0
              ? "no channels cached yet — click \"Refresh from Buffer\" in the settings first"
              : "platform must be \"random\" or one of the refreshed channels";
          platformFinal = String(cfg?.platform_target || "random");
        } else {
          platformFinal = p;
        }
      }
    }
    if (!platformFinal) {
      platformFinal = String(cfg?.platform_target || "random");
    }

    if (Object.keys(fieldErrors).length > 0) {
      return NextResponse.json(
        { error: "validation failed", fieldErrors },
        { status: 400 },
      );
    }

    const captionFinal = (caption ?? "") as string;
    // Direct publishing: always shareNow.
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
