/**
 * GET /api/auto-post/channels — the Buffer channels CACHED in MongoDB.
 *
 * ZERO Buffer API requests: account info (organizations + channels) is
 * fetched once by POST /api/auto-post/channels/refresh (the "Refresh from
 * Buffer" button) and stored in the `buffer_account` collection. This route
 * only reads that cache — opening the page never costs quota.
 *
 * Use the refresh route when channels were connected/disconnected inside
 * Buffer or the account changed.
 */

export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import { readCachedAccount } from "@/lib/buffer";
import { SUPPORTED_PLATFORMS } from "@/lib/types";

export async function GET() {
  try {
    const db = await getDb();
    const cached = await readCachedAccount(db);
    if (!cached) {
      return NextResponse.json({
        organizations: [],
        supported: SUPPORTED_PLATFORMS,
        total_supported_channels: 0,
        fetched_at: null,
        warning:
          "No Buffer account info cached yet — click \"Refresh from Buffer\" once " +
          "to load your channels (this spends 1-2 API requests, once).",
      });
    }
    return NextResponse.json({
      organizations: cached.organizations,
      supported: SUPPORTED_PLATFORMS,
      total_supported_channels: cached.totalSupported,
      fetched_at: cached.fetched_at,
      warning:
        cached.totalSupported === 0
          ? "No TikTok / Instagram / Facebook channel in the cached Buffer account — " +
            "connect one in publish.buffer.com → Channels, then click Refresh."
          : null,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "failed to read cached channels" },
      { status: 500 },
    );
  }
}
