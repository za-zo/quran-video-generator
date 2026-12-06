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
 * PUT semantics for next_post_at (same as auto-run, kept predictable):
 *   enabled=false                      -> next_post_at = null (paused)
 *   enabled=true, freshly enabled      -> next_post_at = now + interval
 *   enabled=true, interval changed     -> next_post_at = now + interval
 *   otherwise                          -> next_post_at kept as-is
 */

export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import {
  stringifyIds,
  PLATFORM_TARGETS,
  POST_MODES,
  type AutoPostConfigRaw,
  type PlatformTarget,
  type PostMode,
} from "@/lib/types";

const CONFIG_ID = "global";
const MAX_INTERVAL_MINUTES = 1440; // 24h
const MAX_CONCURRENT_POSTS = 10;
const MAX_CAPTION_CHARS = 2200;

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
  caption: "",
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
  await col.insertOne(fresh);
  return fresh;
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

  const [running, queued, unposted] = await Promise.all([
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
  ]);

  const lastHeartbeat = doc.last_heartbeat_at ? new Date(doc.last_heartbeat_at as any) : null;
  const workerOnline = !!lastHeartbeat && Date.now() - lastHeartbeat.getTime() < 30_000;

  const { buffer_api_key: _hidden, ...rest } = doc as Record<string, unknown>;
  void _hidden; // never returned

  return {
    ...stringifyIds(rest),
    enabled: Boolean(doc.enabled),
    interval_minutes: Number(doc.interval_minutes ?? 60),
    max_concurrent_posts: Number(doc.max_concurrent_posts ?? 1),
    platform_target: (PLATFORM_TARGETS as readonly string[]).includes(
      String(doc.platform_target),
    )
      ? doc.platform_target
      : "random",
    caption: String(doc.caption ?? ""),
    post_mode: (POST_MODES as readonly string[]).includes(String(doc.post_mode))
      ? doc.post_mode
      : "now",
    next_post_at: doc.next_post_at ?? null,
    worker_online: workerOnline,
    running_count: running,
    queued_count: queued,
    unposted_count: unposted,
    api_key_set: Boolean(effectiveKey),
    api_key_masked: maskKey(effectiveKey),
    api_key_from_env: !docKey && Boolean(envKey),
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

  const platformTarget = String(body?.platform_target ?? "random");
  if (!(PLATFORM_TARGETS as readonly string[]).includes(platformTarget)) {
    fieldErrors.platform_target = `platform must be one of: ${PLATFORM_TARGETS.join(", ")}`;
  }

  // Direct publishing only: the UI no longer offers queue / draft — every
  // post goes live on the page immediately (Buffer shareNow). A legacy
  // value coming from an old client is normalized to "now" instead of being
  // rejected, so posts can never be silently scheduled.
  const postMode = POST_MODES.includes(String(body?.post_mode) as PostMode)
    ? (String(body?.post_mode) as PostMode)
    : "now";

  let caption = String(body?.caption ?? "");
  if (caption.length > MAX_CAPTION_CHARS) {
    fieldErrors.caption = `caption must be ${MAX_CAPTION_CHARS} characters or fewer`;
    caption = caption.slice(0, MAX_CAPTION_CHARS);
  }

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

  if (Object.keys(fieldErrors).length > 0) {
    return NextResponse.json(
      { error: "validation failed", fieldErrors },
      { status: 400 },
    );
  }

  try {
    const db = await getDb();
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
          platform_target: platformTarget as PlatformTarget,
          caption,
          post_mode: postMode as PostMode,
          next_post_at: nextPostAt,
          updated_at: now,
          updated_by: "webapp",
          ...apiKeyUpdate,
        },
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
