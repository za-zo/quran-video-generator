/**
 * Shared Buffer GraphQL client for the webapp API routes.
 *
 * Quota-critical design (Buffer free plan = ~1000 requests / 30 days):
 *   - every request made through this helper is recorded in the
 *     `buffer_request_logs` MongoDB collection (name + status + datetime),
 *     so the /auto-post page can show exactly what consumes quota;
 *   - account info (organizations + channels) is fetched ONLY by the
 *     "Refresh from Buffer" button (POST /api/auto-post/channels/refresh),
 *     cached in the `buffer_account` collection and read back from the
 *     cache everywhere else — no per-post account queries, ever.
 */

import type { Db } from "mongodb";
import { SUPPORTED_PLATFORMS as SUPPORTED, type BufferAccountRaw } from "@/lib/types";

export const BUFFER_API = "https://api.buffer.com";
export const REQUEST_TIMEOUT_MS = 15_000;

// NOTE: Buffer ids use dedicated GraphQL scalar types — a variable declared
// as `ID!` fails validation with "… used in position expecting type
// OrganizationId!". Declared correctly, validated against the live API.
export const ORGS_QUERY = `query GetOrganizations { account { organizations { id name } } }`;
export const CHANNELS_QUERY = `query GetChannels($organizationId: OrganizationId!) {
  channels(input: { organizationId: $organizationId }) { id name service type }
}`;

export const REQ_NAME_ORGS = "Get Buffer organizations (account info)";
export const REQ_NAME_CHANNELS = "Get Buffer channels (account info)";

/**
 * Record one Buffer request in buffer_request_logs.
 * Never throws — a logging failure must never break the caller.
 */
export async function logBufferRequest(
  db: Db,
  name: string,
  ok: boolean,
  detail = "",
): Promise<void> {
  try {
    await db.collection("buffer_request_logs").insertOne({
      name: String(name || "Buffer request").slice(0, 200),
      status: ok ? "success" : "failed",
      detail: String(detail || "").slice(0, 500),
      created_at: new Date(),
    });
  } catch {
    // swallow — the request log is best-effort
  }
}

/**
 * POST one GraphQL request to Buffer.
 *
 * `name` is the human-readable label persisted to buffer_request_logs.
 * Every call (success OR failure) is logged, so the audit trail is complete.
 */
export async function bufferGraphQL(
  db: Db,
  apiKey: string,
  query: string,
  variables: Record<string, unknown> | undefined,
  name: string,
): Promise<Record<string, unknown>> {
  let ok = false;
  let detail = "";
  try {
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
    ok = true;
    return body.data as Record<string, unknown>;
  } catch (err) {
    detail = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    await logBufferRequest(db, name, ok, detail);
  }
}

/**
 * Fetch organizations + channels from Buffer and store them in the
 * `buffer_account` cache doc. This is the ONLY code path that spends
 * quota on account info (1 orgs request + 1 channels request per org).
 */
export async function refreshBufferAccount(
  db: Db,
  apiKey: string,
): Promise<{
  organizations: { id: string; name: string; channels: any[] }[];
  totalSupported: number;
  requestCount: number;
}> {
  let requestCount = 0;
  const orgsData = await bufferGraphQL(db, apiKey, ORGS_QUERY, undefined, REQ_NAME_ORGS);
  requestCount++;
  const organizations: { id: string; name?: string }[] =
    (orgsData?.account as any)?.organizations ?? [];
  if (!Array.isArray(organizations) || organizations.length === 0) {
    throw new Error(
      "The key works, but this Buffer account has no organization with channels. " +
        "Connect at least one TikTok/Instagram/Facebook channel in Buffer.",
    );
  }

  const result: { id: string; name: string; channels: any[] }[] = [];
  for (const org of organizations.slice(0, 5)) {
    const channelsData = await bufferGraphQL(
      db,
      apiKey,
      CHANNELS_QUERY,
      { organizationId: org.id },
      REQ_NAME_CHANNELS,
    );
    requestCount++;
    const channels = ((channelsData?.channels as any[]) ?? []).map((c: any) => {
      const service = String(c?.service ?? "").toLowerCase();
      return {
        id: String(c?.id ?? ""),
        name: String(c?.name ?? ""),
        service,
        type: String(c?.type ?? ""),
        supported: (SUPPORTED as readonly string[]).includes(service),
        organization_id: String(org.id ?? ""),
      };
    });
    result.push({ id: String(org.id), name: String(org.name ?? ""), channels });
  }

  const flatChannels = result.flatMap((org) => org.channels);
  const totalSupported = flatChannels.filter((c) => c.supported).length;

  // Persist the cache — the worker and every page read from here.
  await db.collection<BufferAccountRaw>("buffer_account").updateOne(
    { _id: "global" },
    {
      $set: {
        organizations: result.map((org) => ({ id: org.id, name: org.name })),
        channels: flatChannels,
        fetched_at: new Date(),
      },
    },
    { upsert: true },
  );

  return { organizations: result, totalSupported, requestCount };
}

/**
 * Read the cached Buffer account (organizations + channels) — zero quota.
 * Returns null when nothing has been refreshed yet.
 */
export async function readCachedAccount(db: Db): Promise<{
  organizations: { id: string; name: string; channels: any[] }[];
  fetched_at: Date | null;
  totalSupported: number;
} | null> {
  const doc = await db.collection<BufferAccountRaw>("buffer_account").findOne({ _id: "global" });
  if (!doc) return null;
  const flatChannels: any[] = (doc.channels as any[]) ?? [];
  const organizations = ((doc.organizations as any[]) ?? []).map((org: any) => ({
    id: String(org.id),
    name: String(org.name ?? ""),
    channels: flatChannels.filter((c) => c.organization_id === String(org.id)),
  }));
  return {
    organizations,
    fetched_at: doc.fetched_at ? new Date(doc.fetched_at as any) : null,
    totalSupported: flatChannels.filter((c) => c.supported).length,
  };
}
