"use client";

/**
 * ViewLogsButton — opens the shared ExecutionLogsModal from server
 * components (used on the run detail page /executions/[id]).
 */

import { useState } from "react";
import { ExecutionLogsModal } from "./ExecutionLogsModal";
import type { ExecutionRunDoc } from "@/lib/types";

export function ViewLogsButton({ execution }: { execution: ExecutionRunDoc }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn-ghost" onClick={() => setOpen(true)}>
        ▤ View logs
      </button>
      {open && (
        <ExecutionLogsModal
          executionId={execution._id}
          onClose={() => setOpen(false)}
          initialExecution={execution}
        />
      )}
    </>
  );
}
