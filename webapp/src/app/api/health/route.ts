/**
 * GET /api/health — container healthcheck.
 *
 * Deliberately does NOT touch MongoDB (the process being alive is what
 * matters for a container healthcheck; DB issues surface in the UI).
 * Used by the Dockerfile HEALTHCHECK and by Dokploy.
 */

export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json(
    { ok: true, service: "quran-video-generator", time: new Date().toISOString() },
    { status: 200 },
  );
}
