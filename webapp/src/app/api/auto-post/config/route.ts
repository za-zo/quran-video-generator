/**
 * GET /api/auto-post/config — read the auto-post settings + computed status.
 * PUT /api/auto-post/config — save the auto-post settings.
 *
 * Settings live in the single `autopost_config` doc (_id "global"); the
 * poster lane of the background worker (worker/poster.py) polls it every
 * few seconds, so changes take effect without restarting anything.
 *
 * The Buffer API key is stored on the doc so the operator can paste it
 * here, but it is NEVER returned — only `api_key_set`, a masked preview
 * and whether it comes from the BUFFER_API_KEY env var.
 *
 * Quota-friendly: this route NEVER calls Buffer. The platform target is a
 * cached channel id ("random" otherwise) validated against the
 * `buffer_account` cache, and the caption policy (caption_mode +
 * selected_caption_ids) is validated against the local `captions`
 * collection.
 *
 * PUT semantics for next_post_at (same as auto-run, kept predictable):
 *   enabled=false                      -> next_post_at = null (paused)
 *   enabled=true, freshly enabled      -> next_post_at = now + interval
 *   enabled=true, interval changed     -> next_post_at = now + interval
 *   otherwise                          -> next_post_at kept as-is
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongo";
import { stringifyIds, CAPTION_MODES, CATEGORY_MODES, type AutoPostConfigRaw, type BufferAccountRaw } from "@/lib/types";

const CONFIG_ID = "global";
const MAX_INTERVAL_MINUTES = 1440; // 24h
const MAX_CONCURRENT_POSTS = 10;
const MAX_SELECTED_CAPTIONS = 200;
const MAX_SELECTED_CATEGORIES = 200;

function minutesLabel(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} h` : `${h} h ${m.toString().padStart(2, "0")}`;
}

const DEFAULTS = {
  enabled: false,
  interval_minutes: 60,
  max_concurrent_posts: 1,
  platform_target: "random",
  caption_mode: "random",
  selected_caption_ids: [],
  category_mode: "random",
  selected_category_ids: [],
  post_mode: "now",
  buffer_api_key: "",
  next_post_at: null,
  last_auto_post_at: null,
  last_auto_post_id: null,
  updated_at: new Date(),
  last_heartbeat_at: null,
};

async function readConfigDoc(db: Awaited<ReturnType<typeof getDb>>): Promise<AutoPostConfigRaw> {
  const col = db.collection<AutoPostConfigRaw>("autopost_config");
  const existing = await col.findOne({ _id: CONFIG_ID });
  if (existing) return existing;
  const fresh = { _id: CONFIG_ID, ...DEFAULTS };
  await col.insertOne(fresh as any);
  return fresh as AutoPostConfigRaw;
}

function maskKey(key: string): string | null {
  if (!key) return null;
  if (key.length <= 4) return `••••${key}`;
  return `••••${key.slice(-4)}`;
}

async function buildStatus(db: Awaited<ReturnType<typeof getDb>>) {
  const doc = await readConfigDoc(db);
  const envKey = process.env.BUFFER_API_KEY || "";
  const docKey = String(doc.buffer_api_key || "");
  const effectiveKey = docKey || envKey;

  const [running, queued, unposted, cachedAccount, captionsCount, selectedCaptions, categoriesCount, selectedCategories] =
    await Promise.all([
      db
        .collection("executions")
        .countDocuments({ kind: "post", status: { $in: ["running", "starting"] } }),
      db.collection("executions").countDocuments({ kind: "post", status: "queued" }),
      // The posting backlog: successful outputs, not bad, not yet posted.
      db.collection("execution_slices").countDocuments({
        status: "success",
        output: { $ne: null },
        bad_result: { $ne: true },
        $or: [
          { posted_in: { $exists: false } },
          { posted_in: null },
          { posted_in: "" },
        ],
      }),
      db.collection<BufferAccountRaw>("buffer_account").findOne({ _id: "global" }),
      db.collection("captions").countDocuments({}),
      (async () => {
        // Resolve the selected captions (name + usage) for the picker chips.
        const ids: ObjectId[] = [];
        for (const raw of (doc.selected_caption_ids as any[]) ?? []) {
          try {
            ids.push(new ObjectId(String(raw)));
          } catch {
            // skip invalid id
          }
        }
        if (!ids.length) return [];
        const rows = await db
          .collection("captions")
          .find({ _id: { $in: ids } }, { projection: { name: 1, usage_count: 1 } })
          .toArray();
        return rows.map((c: any) => ({
          _id: String(c._id),
          name: String(c.name ?? ""),
          usage_count: Number(c.usage_count ?? 0),
        }));
      })(),
      // Posting stats for the category policy chips: posted = videos from
      // that category already published (what the rotation minimizes),
      // available = eligible unposted videos it still holds.
      db.collection("categories").countDocuments({}),
      (async () => {
        const ids: ObjectId[] = [];
        for (const raw of (doc.selected_category_ids as any[]) ?? []) {
          try {
            ids.push(new ObjectId(String(raw)));
          } catch {
            // skip invalid id
          }
        }
        if (!ids.length) return [];
        const rows = await db
          .collection("categories")
          .find({ _id: { $in: ids } }, { projection: { name: 1 } })
          .toArray();
        const nameById = new Map(rows.map((r: any) => [String(r._id), String(r.name ?? "")]));
        return Promise.all(
          ids.map(async (id) => {
            const catCond: Record<string, unknown> = {
              selected_category_id: { $in: [id, String(id)] },
            };
            const [posted, available] = await Promise.all([
              db.collection("execution_slices").countDocuments({
                ...catCond,
                posted_in: { $nin: [null, ""] },
              }),
              db.collection("execution_slices").countDocuments({
                ...catCond,
                status: "success",
                output: { $ne: null },
                bad_result: { $ne: true },
                post_claim: { $exists: false },
                $or: [
                  { posted_in: { $exists: false } },
                  { posted_in: null },
                  { posted_in: "" },
                ],
              }),
            ]);
            return {
              _id: String(id),
              name: nameById.get(String(id)) ?? "(deleted category)",
              posted_count: posted,
              available_count: available,
            };
          }),
        );
      })(),
    ]);

  const lastHeartbeat = doc.last_heartbeat_at ? new Date(doc.last_heartbeat_at as any) : null;
  const workerOnline = !!lastHeartbeat && Date.now() - lastHeartbeat.getTime() < 30_000;

  // Normalize a legacy platform name saved by the old UI ("tiktok"…) to
  // "random" — the value is now a channel id or "random", and a bare
  // platform name could never resolve against the cached channels.
  const rawTarget = String(doc.platform_target ?? "random") || "random";
  const platformTarget = ["tiktok", "instagram", "facebook"].includes(rawTarget)
    ? "random"
    : rawTarget;
  const cachedChannels: any[] = (cachedAccount?.channels as any[]) ?? [];
  const cachedChannelIds = new Set(cachedChannels.map((c) => String(c.id)));
  const platformTargetMissing =
    platformTarget !== "random" && cachedChannels.length > 0 && !cachedChannelIds.has(platformTarget);

  const captionMode = (CAPTION_MODES as readonly string[]).includes(String(doc.caption_mode))
    ? String(doc.caption_mode)
    : "random";

  const categoryMode = (CATEGORY_MODES as readonly string[]).includes(String(doc.category_mode))
    ? String(doc.category_mode)
    : "random";

  const { buffer_api_key: _hidden, ...rest } = doc as Record<string, unknown>;
  void _hidden; // never returned

  return {
    ...stringifyIds(rest),
    enabled: Boolean(doc.enabled),
    interval_minutes: Number(doc.interval_minutes ?? 60),
    max_concurrent_posts: Number(doc.max_concurrent_posts ?? 1),
    platform_target: platformTarget,
    caption_mode: captionMode,
    selected_caption_ids: (doc.selected_caption_ids as any[]) ?? [],
    category_mode: categoryMode,
    selected_category_ids: (doc.selected_category_ids as any[]) ?? [],
    post_mode: "now",
    next_post_at: doc.next_post_at ?? null,
    worker_online: workerOnline,
    running_count: running,
    queued_count: queued,
    unposted_count: unposted,
    api_key_set: Boolean(effectiveKey),
    api_key_masked: maskKey(effectiveKey),
    api_key_from_env: !docKey && Boolean(envKey),
    cached_channels_count: cachedChannels.length,
    captions_count: captionsCount,
    selected_captions: selectedCaptions,
    categories_count: categoriesCount,
    selected_categories: selectedCategories,
    platform_target_missing: platformTargetMissing,
    server_now: new Date().toISOString(),
  };
}

export async function GET() {
  try {
    const db = await getDb();
    return NextResponse.json(await buildStatus(db));
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to read config" },
      { status: 500 },
    );
  }
}

export async function PUT(req: NextRequest) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const fieldErrors: Record<string, string> = {};

  const enabled = body?.enabled === true;

  let interval = parseInt(String(body?.interval_minutes ?? 60), 10);
  if (isNaN(interval) || interval < 1 || interval > MAX_INTERVAL_MINUTES) {
    fieldErrors.interval_minutes =
      `interval must be between 1 and ${MAX_INTERVAL_MINUTES} minutes`;
    interval = 60;
  }

  let maxConcurrent = parseInt(String(body?.max_concurrent_posts ?? 1), 10);
  if (isNaN(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > MAX_CONCURRENT_POSTS) {
    fieldErrors.max_concurrent_posts =
      `max concurrent posts must be between 1 and ${MAX_CONCURRENT_POSTS}`;
    maxConcurrent = 1;
  }

  // Platform target: "random" or the id of a channel cached from Buffer
  // (validated against the cache — never against the live API, no quota).
  const platformTarget = String(body?.platform_target ?? "random");
  const selectedIds: string[] = Array.isArray(body?.selected_caption_ids)
    ? body.selected_caption_ids
    : [];

  const captionMode = (CAPTION_MODES as readonly string[]).includes(String(body?.caption_mode))
    ? String(body.caption_mode)
    : "random";

  // Category policy: same shape as the caption policy — random (least-posted
  // category rotation) or a selected set of categories.
  const categoryMode = (CATEGORY_MODES as readonly string[]).includes(String(body?.category_mode))
    ? String(body.category_mode)
    : "random";
  const selectedCategoryIds: string[] = Array.isArray(body?.selected_category_ids)
    ? body.selected_category_ids
    : [];

  // API key: undefined → keep the stored one; a string (even empty) → set it.
  // An empty string clears the stored key, falling back to BUFFER_API_KEY.
  let apiKeyUpdate: Record<string, unknown> = {};
  if (body?.buffer_api_key !== undefined) {
    const key = String(body.buffer_api_key ?? "").trim();
    if (key.length > 400) {
      fieldErrors.buffer_api_key = "API key must be 400 characters or fewer";
    } else {
      apiKeyUpdate = { buffer_api_key: key };
    }
  }

  // Defer validation of platformTarget / captions until the DB is available.
  let platformFinal = platformTarget === "" ? "random" : platformTarget;
  let selectedFinal: string[] = [];

  try {
    const db = await getDb();

    // --- platform_target validation (against the cached channels) -------------
    if (platformFinal !== "random") {
      const cached = await db
        .collection<BufferAccountRaw>("buffer_account")
        .findOne({ _id: "global" });
      const channels: any[] = (cached?.channels as any[]) ?? [];
      const known = new Set(
        channels.filter((c) => c.supported).map((c) => String(c.id)),
      );
      if (channels.length === 0) {
        fieldErrors.platform_target =
          "no channels cached yet — click \"Refresh from Buffer\" first, or keep \"random\"";
      } else if (!known.has(platformFinal)) {
        fieldErrors.platform_target =
          "platform must be \"random\" or one of the refreshed channels";
      }
    }

    // --- selected_caption_ids validation --------------------------------------
    const seen = new Set<string>();
    for (const raw of selectedIds) {
      const id = String(raw);
      if (seen.has(id)) {
        fieldErrors.selected_caption_ids =
          "a caption can only be selected once — remove the duplicate";
        break;
      }
      seen.add(id);
      if (!ObjectId.isValid(id)) {
        fieldErrors.selected_caption_ids = `invalid caption id: ${id.slice(0, 24)}`;
        break;
      }
      selectedFinal.push(id);
      if (selectedFinal.length > MAX_SELECTED_CAPTIONS) {
        fieldErrors.selected_caption_ids =
          `at most ${MAX_SELECTED_CAPTIONS} captions can be selected`;
        break;
      }
    }
    if (!fieldErrors.selected_caption_ids && selectedFinal.length > 0) {
      const found = await db
        .collection("captions")
        .countDocuments({ _id: { $in: selectedFinal.map((id) => new ObjectId(id)) } });
      if (found !== selectedFinal.length) {
        fieldErrors.selected_caption_ids =
          "one or more selected captions no longer exist — refresh the page";
      }
    }
    if (captionMode === "selected" && selectedFinal.length === 0 && !fieldErrors.selected_caption_ids) {
      // allowed: the worker will stop with a clear error if nothing is selected
    }

    // --- selected_category_ids validation --------------------------------------
    const seenCats = new Set<string>();
    const selectedCategoriesFinal: string[] = [];
    for (const raw of selectedCategoryIds) {
      const id = String(raw);
      if (seenCats.has(id)) {
        fieldErrors.selected_category_ids =
          "a category can only be selected once — remove the duplicate";
        break;
      }
      seenCats.add(id);
      if (!ObjectId.isValid(id)) {
        fieldErrors.selected_category_ids = `invalid category id: ${id.slice(0, 24)}`;
        break;
      }
      selectedCategoriesFinal.push(id);
      if (selectedCategoriesFinal.length > MAX_SELECTED_CATEGORIES) {
        fieldErrors.selected_category_ids =
          `at most ${MAX_SELECTED_CATEGORIES} categories can be selected`;
        break;
      }
    }
    if (!fieldErrors.selected_category_ids && selectedCategoriesFinal.length > 0) {
      const foundCats = await db
        .collection("categories")
        .countDocuments({ _id: { $in: selectedCategoriesFinal.map((id) => new ObjectId(id)) } });
      if (foundCats !== selectedCategoriesFinal.length) {
        fieldErrors.selected_category_ids =
          "one or more selected categories no longer exist — refresh the page";
      }
    }
    if (categoryMode === "selected" && selectedCategoriesFinal.length === 0 && !fieldErrors.selected_category_ids) {
      // allowed: the worker will stop with a clear error if nothing is selected
    }

    if (Object.keys(fieldErrors).length > 0) {
      return NextResponse.json(
        { error: "validation failed", fieldErrors },
        { status: 400 },
      );
    }

    const previous = await readConfigDoc(db);

    // next_post_at recompute rules (see header comment).
    const now = new Date();
    let nextPostAt: Date | null = null;
    if (enabled) {
      const wasDisabled = !previous?.enabled;
      const intervalChanged =
        Number(previous?.interval_minutes ?? 60) !== interval;
      const hasExisting = !!previous?.next_post_at;
      if (wasDisabled || intervalChanged || !hasExisting) {
        nextPostAt = new Date(now.getTime() + interval * 60_000);
      } else {
        nextPostAt = (previous!.next_post_at as Date) ?? null;
      }
    }

    await db.collection<AutoPostConfigRaw>("autopost_config").updateOne(
      { _id: CONFIG_ID },
      {
        $set: {
          enabled,
          interval_minutes: interval,
          max_concurrent_posts: maxConcurrent,
          platform_target: platformFinal,
          caption_mode: captionMode,
          selected_caption_ids: selectedFinal,
          category_mode: categoryMode,
          selected_category_ids: selectedCategoriesFinal,
          // Direct publishing only — every post goes live immediately.
          post_mode: "now",
          next_post_at: nextPostAt,
          updated_at: now,
          updated_by: "webapp",
          ...apiKeyUpdate,
        },
        // Drop the legacy single-caption field for good.
        $unset: { caption: "" },
      },
    );

    const status = await buildStatus(db);
    return NextResponse.json({
      ...status,
      message: enabled
        ? `Auto post ON — next post in ${minutesLabel(interval)}`
        : "Auto post OFF — scheduled posts paused",
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to save config" },
      { status: 500 },
    );
  }
}
