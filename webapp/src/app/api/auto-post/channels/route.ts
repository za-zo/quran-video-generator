/**
 * GET /api/auto-post/channels — Buffer connection test + channel listing.
 *
 * Reads the API key from autopost_config (or the BUFFER_API_KEY env var),
 * calls Buffer's GraphQL API server-side (the key is never exposed to the
 * browser) and returns the organizations + the channels connected in the
 * Buffer account, marking which ones auto-post can publish to.
 *
 * Channels themselves are connected INSIDE Buffer (publish.buffer.com →
 * Channels) — the personal API key can only list them, not connect them.
 */

export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import {
  SUPPORTED_PLATFORMS,
  type AutoPostConfigRaw,
} from "@/lib/types";

const BUFFER_API = "https://api.buffer.com";
const REQUEST_TIMEOUT_MS = 15_000;

// NOTE: Buffer ids use dedicated GraphQL scalar types — a variable declared
// as `ID!` fails validation with "… used in position expecting type
// OrganizationId!". Declared correctly, validated against the live API.
const ORGS_QUERY = `query GetOrganizations { account { organizations { id name } } }`;
const CHANNELS_QUERY = `query GetChannels($organizationId: OrganizationId!) {
  channels(input: { organizationId: $organizationId }) { id name service type }
}`;

async function bufferGraphQL(apiKey: string, query: string, variables?: Record<string, unknown>) {
  let resp: Response;
  try {
    resp = await fetch(BUFFER_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ query, variables: variables ?? {} }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (err) {
    throw new Error(
      `Buffer API unreachable (${err instanceof Error ? err.message : "network error"})`,
    );
  }

  if (resp.status === 401) {
    throw new Error("Buffer rejected the API key (401) — check the key in the settings");
  }
  if (resp.status === 429) {
    const retry = resp.headers.get("retry-after");
    throw new Error(`Buffer rate limit hit (429)${retry ? ` — retry after ${retry}s` : ""}`);
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Buffer API error HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }

  const body = await resp.json().catch(() => {
    throw new Error("Buffer API returned invalid JSON");
  });

  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    const messages = body.errors
      .slice(0, 3)
      .map((e: any) => e?.message ?? String(e))
      .join("; ");
    throw new Error(`Buffer API error: ${messages}`);
  }
  if (!body?.data || typeof body.data !== "object") {
    throw new Error("Unexpected Buffer API response shape");
  }
  return body.data;
}

export async function GET() {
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

    const orgsData = await bufferGraphQL(apiKey, ORGS_QUERY);
    const organizations: { id: string; name?: string }[] =
      orgsData?.account?.organizations ?? [];
    if (!Array.isArray(organizations) || organizations.length === 0) {
      return NextResponse.json({
        organizations: [],
        supported: SUPPORTED_PLATFORMS,
        warning:
          "The key works, but this Buffer account has no organization with channels. " +
          "Connect at least one TikTok/Instagram/Facebook channel in Buffer.",
      });
    }

    const result = await Promise.all(
      organizations.slice(0, 5).map(async (org: any) => {
        const channelsData = await bufferGraphQL(apiKey, CHANNELS_QUERY, {
          organizationId: org.id,
        });
        const channels = (channelsData?.channels ?? []).map((c: any) => {
          const service = String(c?.service ?? "").toLowerCase();
          return {
            id: String(c?.id ?? ""),
            name: String(c?.name ?? ""),
            service,
            type: String(c?.type ?? ""),
            supported: (SUPPORTED_PLATFORMS as readonly string[]).includes(service),
          };
        });
        return { id: org.id, name: String(org.name ?? ""), channels };
      }),
    );

    const totalSupported = result.reduce(
      (n, org) => n + org.channels.filter((c: any) => c.supported).length,
      0,
    );

    return NextResponse.json({
      organizations: result,
      supported: SUPPORTED_PLATFORMS,
      total_supported_channels: totalSupported,
      warning:
        totalSupported === 0
          ? "No TikTok / Instagram / Facebook channel found in this Buffer account — " +
            "connect one in publish.buffer.com → Channels."
          : null,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Buffer connection failed" },
      { status: 502 },
    );
  }
}
