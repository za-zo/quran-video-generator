/**
 * Middleware — one guard: reject Server Action invocations.
 *
 * WHY
 * This webapp does NOT use Next.js Server Actions — every mutation goes
 * through stable API routes (/api/…). But browsers keep a page open across
 * redeploys, and a stale tab (or a bot) still sends POST requests with the
 * `Next-Action` header referencing action ids from the previous deployment.
 * Next.js 14 then logs the noisy
 *
 *   Error: Failed to find Server Action "xxxx".
 *   This request might be from an older or newer deployment.
 *   Original error: Cannot read properties of undefined (reading 'workers')
 *
 * Because the app has zero server actions, ANY such request is guaranteed
 * to be stale/bogus, so we short-circuit it here with a clean 400 and a
 * message the operator (or their console) can act on — instead of an
 * internal error + stack trace in the container logs.
 */

import { NextRequest, NextResponse } from "next/server";

export function middleware(req: NextRequest) {
  if (req.method === "POST" && req.headers.has("next-action")) {
    return new NextResponse(
      JSON.stringify({
        error:
          "This app has no Server Actions — your page is from an older deployment. " +
          "Hard-refresh the page (Ctrl/Cmd+Shift+R).",
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
  return NextResponse.next();
}

export const config = {
  // Run on every route except Next's static assets.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
