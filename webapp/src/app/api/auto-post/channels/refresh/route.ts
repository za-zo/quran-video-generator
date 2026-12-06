/**
 * POST /api/auto-post/channels/refresh — fetch organizations + channels from
 * Buffer and cache them in the `buffer_account` collection.
 *
 * This is the ONLY place that spends quota on account info (1 orgs request
 * + 1 channels request per organization) — the worker and every page read
 * the cache afterwards, so a post never re-fetches ids/platforms.
 *
 * Each Buffer request made here is recorded in `buffer_request_logs`
 * (name, status, datetime) — the quota audit trail.
 *
 * A stale `platform_target` is NOT silently reset here: the config status
 * reports it (platform_target_missing) and the worker fails loudly, so
 * nothing is silently re-routed.
 */

export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import { refreshBufferAccount } from "@/lib/buffer";
import { SUPPORTED_PLATFORMS, type AutoPostConfigRaw } from "@/lib/types";

export async function POST() {
  try {
    const db = await getDb();
    const cfg = await db
      .collection<AutoPostConfigRaw>("autopost_config")
      .findOne({ _id: "global" });
    const apiKey = String(cfg?.buffer_api_key || "").trim() || process.env.BUFFER_API_KEY || "";

    if (!apiKey) {
      return NextResponse.json(
        { error: "No Buffer API key configured — paste one in the Auto Post settings first." },
        { status: 400 },
      );
    }

    const { organizations, totalSupported, requestCount } = await refreshBufferAccount(
      db,
      apiKey,
    );

    return NextResponse.json({
      organizations,
      supported: SUPPORTED_PLATFORMS,
      total_supported_channels: totalSupported,
      request_count: requestCount,
      message:
        totalSupported > 0
          ? `Connection OK — ${totalSupported} publishable channel(s) cached (${requestCount} API request(s) spent)`
          : "Key works, but no TikTok / Instagram / Facebook channel found — connect one in Buffer and refresh again.",
      warning:
        totalSupported === 0
          ? "No TikTok / Instagram / Facebook channel in this Buffer account — " +
            "connect one in publish.buffer.com → Channels."
          : null,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Buffer refresh failed" },
      { status: 502 },
    );
  }
}
