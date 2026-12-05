export const dynamic = "force-dynamic";

import { Suspense } from "react";
import { ExecutionsView } from "@/components/ExecutionsView";

export const metadata = {
  title: "Executions — Quran Video Generator",
};

export default function ExecutionsPage() {
  return (
    <Suspense
      fallback={
        <div className="px-8 py-16 text-mute font-mono text-sm">loading…</div>
      }
    >
      <ExecutionsView />
    </Suspense>
  );
}
