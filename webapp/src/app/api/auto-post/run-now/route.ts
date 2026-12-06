/**
 * POST /api/auto-post/run-now — trigger a manual Buffer post (queued
 * immediately).
 *
 * Body: { use_defaults?: boolean  (default true),
 *         caption?: string,
 *         platform?: "" | "random" | <cached channel id>,
 *         category_mode?: "random" | "selected",
 *         selected_category_ids?: string[] }
 *
 *   use_defaults — true (the default): the run uses the Auto Post config
 *                  for BOTH the platform and the category policy (they are
 *                  snapshotted here so the execution is self-describing);
 *                  only the caption may still override.
 *                  false: the platform / category fields below replace the
 *                  config for this one run:
 *   platform      — "random" (least-posted platform) or the id of a channel
 *                  cached from Buffer (validated against the cache — no
 *                  API request).
 *   category_mode — "random": the worker rotates categories by least-posted
 *                  count; "selected": the same rotation restricted to
 *                  selected_category_ids (one id = always that category).
 *   caption       — optional manual override text. Empty/omitted = the
 *                  config caption policy applies (random least-used /
 *                  selected set), resolved by the worker at post time.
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
import { stringifyIds, CATEGORY_MODES, type AutoPostConfigRaw, type BufferAccountRaw } from "@/lib/types";

const MAX_SELECTED_CATEGORIES = 200;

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

  // "Use default config" (default true): platform + category policy come
  // from the Auto Post settings instead of the request body. For backward
  // compatibility, an explicit non-empty platform in the body still counts
  // as an override (the old popup sent just that field).
  const rawPlatformBody = String(body?.platform ?? "");
  const useDefaults = body?.use_defaults !== false && rawPlatformBody === "";

  try {
    const db = await getDb();

    // Config defaults for anything the request omitted.
    const cfg = await db
      .collection<AutoPostConfigRaw>("autopost_config")
      .findOne({ _id: "global" });

    // --- Platform resolution ---------------------------------------------
    // "" or use_defaults → config default; "random" → random; channel id →
    // that channel (validated against the cached Buffer account — zero quota).
    let platformFinal = "";
    const rawPlatform = rawPlatformBody;
    if (!useDefaults && rawPlatform !== "") {
      if (rawPlatform === "random") {
        platformFinal = "random";
      } else {
        const cached = await db
          .collection<BufferAccountRaw>("buffer_account")
          .findOne({ _id: "global" });
        const channels: any[] = (cached?.channels as any[]) ?? [];
        const match = channels.find((c) => String(c.id) === rawPlatform && c.supported);
        if (!match) {
          fieldErrors.platform =
            channels.length === 0
              ? "no channels cached yet — click \"Refresh from Buffer\" in the settings first"
              : "platform must be \"random\" or one of the refreshed channels";
        } else {
          platformFinal = rawPlatform;
        }
      }
    }
    if (!platformFinal) {
      platformFinal = String(cfg?.platform_target || "random");
    }

    // --- Category policy resolution (snapshotted on the run) --------------
    let categoryMode = "random";
    let selectedCategoryIds: string[] = [];

    // The category override applies only when the body actually carries it
    // (and the popup turned "use default config" off) — otherwise the
    // config policy is snapshotted so the execution is self-describing.
    const bodyCategoryMode = String(body?.category_mode ?? "");
    const categoryOverride =
      !useDefaults && (CATEGORY_MODES as readonly string[]).includes(bodyCategoryMode);

    if (!categoryOverride) {
      // Snapshot the config policy so the execution is self-describing.
      categoryMode = String(cfg?.category_mode || "random");
      if (!(CATEGORY_MODES as readonly string[]).includes(categoryMode)) {
        categoryMode = "random";
      }
      selectedCategoryIds = Array.isArray(cfg?.selected_category_ids)
        ? cfg.selected_category_ids.map((id: any) => String(id))
        : [];
    } else {
      categoryMode = bodyCategoryMode;
      if (Array.isArray(body?.selected_category_ids)) {
        const seen = new Set<string>();
        for (const raw of body.selected_category_ids) {
          const id = String(raw);
          if (seen.has(id)) {
            fieldErrors.selected_category_ids =
              "a category can only be selected once — remove the duplicate";
            break;
          }
          seen.add(id);
          if (!ObjectId.isValid(id)) {
            fieldErrors.selected_category_ids = `invalid category id: ${id.slice(0, 24)}`;
            break;
          }
          selectedCategoryIds.push(id);
          if (selectedCategoryIds.length > MAX_SELECTED_CATEGORIES) {
            fieldErrors.selected_category_ids =
              `at most ${MAX_SELECTED_CATEGORIES} categories can be selected`;
            break;
          }
        }
      }
      if (!fieldErrors.selected_category_ids && selectedCategoryIds.length > 0) {
        const found = await db
          .collection("categories")
          .countDocuments({
            _id: { $in: selectedCategoryIds.map((id) => new ObjectId(id)) },
          });
        if (found !== selectedCategoryIds.length) {
          fieldErrors.selected_category_ids =
            "one or more selected categories no longer exist — refresh the page";
        }
      }
      if (
        categoryMode === "selected" &&
        selectedCategoryIds.length === 0 &&
        !fieldErrors.selected_category_ids
      ) {
        fieldErrors.selected_category_ids =
          "select at least one category, or re-enable random category";
      }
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
        category_mode: categoryMode,
        selected_category_ids: selectedCategoryIds,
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
