"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Robot, Star } from "@phosphor-icons/react/ssr";
import { overrideAiConsentAction, rateAction, rescoreAction } from "@/app/actions/team";
import { confirmDialog } from "@/components/ConfirmDialog";
import { RATING_CRITERIA, STANDARD_CRITERIA, disagreements, formatScore, summarizeRatings, type Criterion, type CriterionKey, type RatingSummary, type Scores } from "@/lib/team/ratings";

export type AiRatingView =
  | { kind: "scores"; scores: Scores; reasons: Partial<Record<CriterionKey, string>>; fazit: string | null; at: string }
  | { kind: "blocked"; reason: "manipulation" | "unreadable"; at: string }
  | { kind: "none" }
  /** KI bewertet gerade (automatisch beim Öffnen) */
  | { kind: "pending" }
  /** Bewerbung vor Einführung der KI-Punkte eingereicht (Einwilligung deckt es nicht) */
  | { kind: "notAllowed"; consent?: { requestedAt: string; answer: "granted" | "denied" | null; answeredAt: string | null } | null }
  /** Automatik gerade nicht möglich (z. B. Budget aufgebraucht) */
  | { kind: "unavailable"; reason: string }
  | { kind: "off" };

/** Bewertungsbogen: eigene Punkte pro Kriterium + Durchschnitt des Teams. */
export function RatingPanel({
  applicationId,
  mine,
  myNote,
  summary,
  raters,
  ai = { kind: "off" },
  bot,
  isAdmin = false,
  criteria = STANDARD_CRITERIA,
  consentGrantedAt = null,
  blind = false,
  requiredRaters = 0,
  disagreeAt = 2,
}: {
  applicationId: string;
  /** Kriterien der Stelle (eigener Bogen oder Standard) */
  criteria?: readonly Criterion[];
  mine: Scores;
  myNote: string | null;
  summary: RatingSummary;
  raters: { name: string; avg: number | null }[];
  ai?: AiRatingView;
  bot?: { name: string; avatarUrl: string };
  isAdmin?: boolean;
  /** Bewerber hat die KI-Einschätzung im Portal-Pop-up erlaubt (ISO) */
  consentGrantedAt?: string | null;
  /** Zweitmeinung: Team-Schnitt, KI und andere Bewertungen ausblenden, bis selbst bewertet wurde */
  blind?: boolean;
  /** So viele Prüfer braucht die Bewerbung (Einstellung rating.requiredRaters) */
  requiredRaters?: number;
  /** Ab so vielen Punkten Unterschied wird ein Kriterium markiert */
  disagreeAt?: number;
}) {
  const split = new Set(disagreements(summary, disagreeAt));
  const aiScores = ai.kind === "scores" ? ai.scores : null;
  // KI bewertet nur die Standard-Kriterien – bei eigenem Bogen ohne KI-Spalte
  const standard = criteria === STANDARD_CRITERIA || criteria.every((c) => !c.key.startsWith("p_"));
  const aiOverall = aiScores ? summarizeRatings([{ scores: aiScores }]).overall : null;
  const [scores, setScores] = useState<Scores>(mine);
  const [note, setNote] = useState(myNote ?? "");
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const dirty = JSON.stringify(scores) !== JSON.stringify(mine) || note !== (myNote ?? "");

  function save() {
    setMsg(null);
    start(async () => {
      const clean = Object.fromEntries(Object.entries(scores).filter((e): e is [string, number] => typeof e[1] === "number"));
      const r = await rateAction({ applicationId, scores: clean, note });
      setMsg(r.ok ? { ok: true, text: "Gespeichert." } : { ok: false, text: r.error });
    });
  }

  return (
    <div className="space-y-3">
      {blind && (
        <p className="rounded-xl border border-red-line bg-red-soft/40 p-3 text-xs text-fg-2" data-testid="rating-blind">
          <strong className="text-fg">Du wurdest um eine Zweitmeinung gebeten.</strong> Bewerte zuerst selbst – danach siehst du Team-Schnitt, KI und die anderen Bewertungen.
        </p>
      )}
      {requiredRaters > 1 && (
        <p className={`text-xs ${summary.raters >= requiredRaters ? "text-[var(--tone-success)]" : "text-muted"}`} data-testid="rating-raters">
          👥 Prüfer: {Math.min(summary.raters, requiredRaters)} von {requiredRaters}
          {summary.raters >= requiredRaters ? " ✓" : summary.raters === 0 ? " – noch niemand hat bewertet" : " – Zweitmeinung fehlt noch"}
        </p>
      )}
      {!blind && (
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-sm text-muted">
          Team-Schnitt{summary.raters ? ` (${summary.raters} ${summary.raters === 1 ? "Bewertung" : "Bewertungen"})` : ""}
        </p>
        <p className="font-display text-2xl tabular-nums" data-testid="rating-overall">
          {formatScore(summary.overall)}
          <span className="text-sm text-muted"> / 5</span>
        </p>
      </div>
      )}
      {!blind && summary.overallSd !== null && (
        <p className={`text-xs ${split.size ? "text-[var(--tone-warn)]" : "text-muted"}`} data-testid="rating-deviation">
          Abweichung zwischen den Prüfern: ± {formatScore(summary.overallSd)} (Schnitte liegen {formatScore(summary.overallSpread)} auseinander)
          {split.size > 0 && ` · bei ${split.size} ${split.size === 1 ? "Kriterium" : "Kriterien"} ${disagreeAt}+ Punkte Unterschied – kurz besprechen`}
        </p>
      )}
      <ul className="space-y-1">
        {criteria.map((c) => {
          const val = scores[c.key] ?? 0;
          const team = summary.perCriterion[c.key] ?? { avg: null, count: 0, spread: null, sd: null };
          const apart = split.has(c.key);
          return (
            <li key={c.key} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2">
              <span className="text-xs text-fg-2 truncate" title={c.hint ? `${c.label} – ${c.hint}` : c.label}>
                {c.label}
              </span>
              <span className="flex" role="radiogroup" aria-label={c.label}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    role="radio"
                    aria-checked={val === n}
                    aria-label={`${c.label}: ${n} von 5`}
                    disabled={pending}
                    onClick={() => setScores((s) => ({ ...s, [c.key]: s[c.key] === n ? undefined : n }))}
                    className={`p-[3px] rounded transition-colors ${n <= val ? "text-[var(--tone-warn)]" : "text-faint hover:text-muted"}`}
                  >
                    <Star size={15} weight={n <= val ? "fill" : "regular"} aria-hidden />
                  </button>
                ))}
              </span>
              {blind ? <span /> : (
              <span className="flex items-center justify-end gap-1.5 text-[0.7rem] text-muted tabular-nums min-w-[4.5rem]">
                {aiScores && standard && (
                  <span className="nv-pill nv-tone-info !py-0 !px-1.5 cursor-help" title={ai.kind === "scores" ? (ai.reasons[c.key as CriterionKey] ?? "Ohne Begründung") : undefined}>
                    KI {aiScores[c.key] ?? "–"}
                  </span>
                )}
                <span title="Schnitt des Teams">Ø {formatScore(team.avg)}</span>
                {team.sd !== null && (
                  <span
                    className={apart ? "nv-pill nv-tone-warn !py-0 !px-1.5" : "text-faint"}
                    title={`Standardabweichung ± ${formatScore(team.sd)} · Spanne ${team.spread} Punkte (${team.count} Prüfer)`}
                    data-testid={apart ? "criterion-split" : undefined}
                  >
                    ±{formatScore(team.sd)}
                  </span>
                )}
              </span>
              )}
            </li>
          );
        })}
      </ul>
      {!blind && <AiBlock applicationId={applicationId} ai={ai} overall={aiOverall} bot={bot} isAdmin={isAdmin} consentGrantedAt={consentGrantedAt} />}
      <textarea
        className="nv-input text-sm !min-h-12"
        rows={2}
        placeholder="Kurze Begründung (nur intern, optional)"
        maxLength={1000}
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <div className="flex items-center gap-2">
        <button type="button" className="nv-btn nv-btn-primary nv-btn-sm" disabled={pending || !dirty} onClick={save}>
          {pending ? "Speichere …" : "Bewertung speichern"}
        </button>
        {msg && <span className={`text-xs ${msg.ok ? "text-muted" : "nv-error"}`}>{msg.text}</span>}
      </div>
      {!blind && raters.length > 0 && (
        <ul className="space-y-1 text-xs text-muted border-t border-line pt-2">
          {raters.map((r, i) => (
            <li key={i} className="flex justify-between gap-2">
              <span>{r.name}</span>
              <span className="tabular-nums text-fg-2">Ø {formatScore(r.avg)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** KI-Einschätzung: Schnitt, Begründungen, Neu-Berechnen. Zählt nicht zum Team-Schnitt. */
function AiBlock({
  applicationId,
  ai,
  overall,
  bot,
  isAdmin,
  consentGrantedAt,
}: {
  applicationId: string;
  ai: AiRatingView;
  overall: number | null;
  bot?: { name: string; avatarUrl: string };
  isAdmin: boolean;
  consentGrantedAt?: string | null;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Läuft die Bewertung gerade, nach kurzer Zeit neu laden
  useEffect(() => {
    if (ai.kind !== "pending") return;
    const t = setTimeout(() => router.refresh(), 15_000);
    return () => clearTimeout(t);
  }, [ai.kind, router]);
  if (ai.kind === "off")
    // Bewerber hat zugestimmt, aber die KI ist aus: sonst fragt man sich, wo die Punkte bleiben
    return consentGrantedAt ? (
      <div className="rounded-xl border border-line bg-surface-2/40 p-3 space-y-1" data-testid="ai-off-hint">
        <p className="flex items-center gap-1.5 text-xs font-medium">
          <Robot size={14} aria-hidden /> KI-Einschätzung
        </p>
        <p className="text-xs text-muted">
          ✓ Vom Bewerber am {fmtDay(consentGrantedAt)} erlaubt – die KI ist aber ausgeschaltet.{" "}
          {isAdmin ? (
            <Link href="/team/admin/ki" className="nv-link">
              Unter Admin → KI einschalten
            </Link>
          ) : (
            "Ein Admin kann sie unter Admin → KI einschalten."
          )}
        </p>
      </div>
    ) : null;
  if (ai.kind === "notAllowed") {
    const override = async () => {
      const ok = await confirmDialog({
        title: "KI-Punkte trotzdem berechnen?",
        body: "Diese Bewerbung wurde vor Einführung der KI-Punkte abgeschickt. Ihre Antworten gehen dann zur Bewertung an die KI (Anthropic).\n\nNur fortfahren, wenn der Bewerber zugestimmt hat (z. B. per Nachricht). Die Freigabe wird mit deinem Namen im Audit-Log gespeichert.",
        confirmLabel: "Bewerber hat zugestimmt",
      });
      if (!ok) return;
      start(async () => {
        setError(null);
        const r = await overrideAiConsentAction(applicationId);
        if (!r.ok) setError(r.error);
      });
    };
    return (
      <div className="rounded-xl border border-line bg-surface-2/40 p-3 space-y-2" data-testid="ai-rating-locked">
        <p className="flex items-center gap-1.5 text-xs font-medium">
          <Robot size={14} aria-hidden /> KI-Einschätzung
        </p>
        {ai.consent?.answer === "denied" ? (
          <p className="text-xs text-muted" data-testid="ai-consent-denied">
            Der Bewerber hat die KI-Einschätzung am {fmtDay(ai.consent.answeredAt)} <strong className="text-fg">abgelehnt</strong>. Bitte ohne KI bewerten.
          </p>
        ) : ai.consent ? (
          <p className="text-xs text-muted" data-testid="ai-consent-pending">
            Zustimmung am {fmtDay(ai.consent.requestedAt)} angefragt – der Bewerber hat im Portal noch nicht geantwortet.
          </p>
        ) : (
          <p className="text-xs text-muted">Bewerbung von vor dem 12.11.2026 – automatisch bewertet die KI nur neuere (Datenschutz-Einwilligung). Frag mit dem Baustein „KI-Einschätzung – Zustimmung“ nach: Der Bewerber bekommt im Portal Knöpfe zum Erlauben oder Ablehnen.</p>
        )}
        {ai.consent?.answer === "denied" ? null : isAdmin ? (
          <button type="button" className="nv-btn nv-btn-ghost nv-btn-sm w-full" disabled={pending} onClick={override} data-testid="ai-override">
            <Robot size={14} aria-hidden /> {pending ? "KI bewertet … (bis zu 30 s)" : "KI-Punkte freigeben & berechnen"}
          </button>
        ) : (
          <p className="text-[0.7rem] text-faint">Ein Admin kann die KI-Punkte freigeben, wenn der Bewerber zugestimmt hat.</p>
        )}
        {error && <p className="nv-error text-xs">{error}</p>}
      </div>
    );
  }
  const run = () =>
    start(async () => {
      setError(null);
      const r = await rescoreAction(applicationId);
      if (!r.ok) setError(r.error);
    });
  return (
    <div className="rounded-xl border border-line bg-surface-2/40 p-3 space-y-2" data-testid="ai-rating">
      {consentGrantedAt && (
        <p className="text-[0.7rem] text-muted" data-testid="ai-consent-granted">
          ✓ Vom Bewerber am {fmtDay(consentGrantedAt)} im Portal erlaubt
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-xs font-medium">
          {bot ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={bot.avatarUrl} alt="" width={18} height={18} className="rounded-full" />
          ) : (
            <Robot size={14} aria-hidden />
          )}
          KI-Einschätzung{bot ? <span className="font-normal text-muted"> · {bot.name}</span> : null}
        </p>
        {overall !== null && (
          <p className="text-sm tabular-nums">
            {formatScore(overall)}
            <span className="text-xs text-muted"> / 5</span>
          </p>
        )}
      </div>
      {ai.kind === "scores" && (
        <details className="text-xs text-fg-2">
          <summary className="cursor-pointer text-muted">Begründungen{ai.fazit ? " & Fazit" : ""}</summary>
          <ul className="mt-1.5 space-y-1">
            {RATING_CRITERIA.filter((c) => ai.reasons[c.key]).map((c) => (
              <li key={c.key}>
                <span className="text-muted">{c.label}:</span> {ai.reasons[c.key]}
              </li>
            ))}
          </ul>
          {ai.fazit && <p className="mt-1.5 italic">{ai.fazit}</p>}
        </details>
      )}
      {ai.kind === "blocked" && (
        <p className="text-xs text-[var(--tone-danger)]">
          {ai.reason === "manipulation"
            ? "Keine KI-Punkte: In der Bewerbung wurde ein möglicher Manipulationsversuch erkannt. Bitte selbst bewerten."
            : "Die KI-Antwort war nicht auswertbar. Versuch es nochmal."}
        </p>
      )}
      {ai.kind === "none" && <p className="text-xs text-muted">Noch keine KI-Punkte.</p>}
      {ai.kind === "unavailable" && <p className="text-xs text-muted">Noch keine KI-Punkte: {ai.reason}</p>}
      {ai.kind === "pending" && <p className="text-xs text-muted">Die KI bewertet die Bewerbung gerade … (aktualisiert sich gleich)</p>}
      <div className="flex items-center gap-2">
        <button type="button" className="nv-btn nv-btn-quiet nv-btn-sm !px-2" disabled={pending || ai.kind === "pending"} onClick={run}>
          {pending ? "Berechne …" : ai.kind === "none" || ai.kind === "unavailable" ? "KI-Punkte berechnen" : "Neu berechnen"}
        </button>
        {error && <span className="nv-error text-xs">{error}</span>}
      </div>
      <p className="text-[0.65rem] text-faint">Nur Orientierung – zählt nicht zum Team-Schnitt, entscheiden tut das Team.</p>
    </div>
  );
}

const fmtDay = (iso: string | null | undefined) =>
  iso ? new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", day: "numeric", month: "long" }).format(new Date(iso)) : "–";
