"use client";

import { useState, useTransition } from "react";
import { checkDmAction } from "@/app/actions/application";

/** Bewerber: „DMs sind offen – jetzt prüfen“ während der DM-Frist. */
export function DmCheckButton({ applicationId }: { applicationId: string }) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="mt-3 space-y-2">
      <button
        type="button"
        className="nv-btn nv-btn-primary nv-btn-sm"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const r = await checkDmAction(applicationId);
            setMsg(r.ok ? r.data.message : r.error);
          })
        }
      >
        {pending ? "Prüfe …" : "✅ DMs sind offen – jetzt prüfen"}
      </button>
      {msg && <p className="text-sm">{msg}</p>}
    </div>
  );
}
