"use client";

/**
 * CountdownTimer — live "in 41m 12s" countdown towards a target instant.
 *
 * Re-renders every second. Accepts `serverNow` so the client can correct
 * its own clock skew (offset = serverNow - clientNow at fetch time).
 * When the target is in the past, renders the "due" state — the auto
 * scheduler is waiting for a free slot or the worker is offline.
 */

import { useEffect, useState } from "react";

function fmt(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m.toString().padStart(2, "0")}m`;
  return `${m}m ${s.toString().padStart(2, "0")}s`;
}

export function CountdownTimer({
  target,
  serverNow,
  dueLabel = "due — waiting",
}: {
  target: string | Date | null | undefined;
  /** ISO timestamp of the server at data-fetch time (skew correction). */
  serverNow?: string | null;
  dueLabel?: string;
}) {
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  if (!target) return <span className="text-mute">—</span>;

  // Correct client clock skew once (offset stays stable enough for a countdown).
  let skew = 0;
  if (serverNow) {
    const fetched = new Date(serverNow).getTime();
    if (!isNaN(fetched)) skew = fetched - Date.now();
  }
  const targetMs = new Date(target).getTime();
  if (isNaN(targetMs)) return <span className="text-mute">—</span>;
  const remaining = targetMs - (now + skew);

  if (remaining <= 0) {
    return (
      <span className="font-mono text-2xs uppercase tracking-wide-2 text-accentSoft" title="the scheduler is waiting for a free slot (or the worker is offline)">
        {dueLabel}
      </span>
    );
  }
  return <span className="num text-sm">{fmt(remaining)}</span>;
}
