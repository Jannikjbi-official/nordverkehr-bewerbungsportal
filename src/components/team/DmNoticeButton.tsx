"use client";

import { useState, useTransition } from "react";
import { sendDmNoticeAction } from "@/app/actions/team";

const time = (iso: string) => new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Berlin" }).format(new Date(iso));

/** Team: Hinweis „DMs öffnen“ mit Frist auslösen (pro Bewerbung einmal) bzw. laufende Frist anzeigen. */
export function DmNoticeButton({ applicationId, deadline, manualUsed, hours }: { applicationId: string; deadline: string | null; manualUsed: boolean; hours: number }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(deadline);

  if (running) {
    return (
      <p className="text-sm">
        ⏰ Hinweis im privaten Thread im Stellen-Kanal ist raus. Frist bis <strong>{time(running)}</strong> – sind die DMs dann noch zu, wird die Bewerbung automatisch
        abgelehnt (ohne Sperrfrist).
      </p>
    );
  }
  if (manualUsed) return <p className="text-sm text-muted">Den Hinweis „DMs öffnen“ hat das Team für diese Bewerbung schon einmal ausgelöst.</p>;
  if (hours <= 0) return <p className="text-sm text-muted">Die Frist bei geschlossenen DMs ist ausgeschaltet (Admin → Bewerbungen & Ablauf).</p>;
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted">
        Der Bewerber wird in einem privaten Thread im Stellen-Kanal erwähnt und bekommt {hours} Stunde{hours === 1 ? "" : "n"} Zeit, seine DMs zu öffnen – sonst wird die
        Bewerbung automatisch abgelehnt. Geht pro Bewerbung einmal.
      </p>
      <button
        type="button"
        className="nv-btn nv-btn-ghost nv-btn-sm"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null);
            if (!confirm(`Hinweis „DMs öffnen“ senden? Nach ${hours} Stunde${hours === 1 ? "" : "n"} mit geschlossenen DMs wird die Bewerbung automatisch abgelehnt.`)) return;
            const r = await sendDmNoticeAction(applicationId);
            if (r.ok) setRunning(r.data.deadline);
            else setError(r.error);
          })
        }
      >
        {pending ? "Wird gesendet …" : "📭 Hinweis „DMs öffnen“ senden"}
      </button>
      {error && <p className="nv-error text-sm">{error}</p>}
    </div>
  );
}
