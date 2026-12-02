import type { PrismaClient } from "@prisma/client";
import { publicEnv } from "@/lib/env";
import { getSettings } from "@/lib/settings";
import { hasScores } from "@/lib/team/service";
import { whitelistUsage } from "@/lib/whitelist/waitlist";

/**
 * Team-Übersicht für jannikjbi.de (Admin → Team): was das Team im Portal gerade
 * abarbeiten muss – nur Zahlen, keine Namen oder Inhalte.
 *   GET /api/team-uebersicht   Authorization: Bearer <TEAM_UEBERSICHT_TOKEN>
 */

const HOUR = 3_600_000;
/** Ab diesem Alter gilt ein offener Punkt als dringend. */
export const URGENT_AFTER_MS = 48 * HOUR;

export type OverviewPoint = {
  label: string;
  anzahl: number;
  href: string;
  aeltestesSeit: string | null;
  dringend: boolean;
};

export type TeamOverview = {
  portal: string;
  url: string;
  stand: string;
  punkte: OverviewPoint[];
};

/** Token aus der Umgebung (mindestens 16 Zeichen, sonst aus). */
export function overviewToken(env: Record<string, string | undefined> = process.env): string | null {
  const t = env.TEAM_UEBERSICHT_TOKEN?.trim();
  return t && t.length >= 16 ? t : null;
}

/** Ein Punkt der Übersicht (rein, für Tests). `ageCounts` = false: Alter macht ihn nie dringend. */
export function point(
  label: string,
  anzahl: number,
  path: string,
  oldest: Date | null | undefined,
  now: Date,
  opts: { ageCounts?: boolean; base?: string } = {},
): OverviewPoint {
  const base = (opts.base ?? publicEnv.appUrl).replace(/\/+$/, "");
  const since = anzahl > 0 && oldest ? oldest : null;
  return {
    label,
    anzahl,
    href: `${base}${path}`,
    aeltestesSeit: since ? since.toISOString() : null,
    dringend: (opts.ageCounts ?? true) && !!since && now.getTime() - since.getTime() > URGENT_AFTER_MS,
  };
}

const minDate = (dates: (Date | null | undefined)[]) =>
  dates.reduce<Date | null>((m, d) => (d && (!m || d < m) ? d : m), null);

export async function buildTeamOverview(db: PrismaClient, now = new Date()): Promise<TeamOverview> {
  const s = await getSettings();
  const real = { isTest: { not: true } } as const;
  const open = ["SUBMITTED", "IN_REVIEW", "INTERVIEW"] as const;

  const [neu, unread, rating, requests, interviews, noDate] = await Promise.all([
    // Neue, noch nicht angefasste Bewerbungen
    db.application.aggregate({ where: { ...real, status: "SUBMITTED" }, _count: true, _min: { submittedAt: true } }),
    // Antworten von Bewerbern, die noch niemand gelesen hat (je Bewerbung, älteste Nachricht)
    db.message.groupBy({
      by: ["applicationId"],
      where: { direction: "APPLICANT_TO_TEAM", readAt: null, application: { ...real, status: { not: "DRAFT" } } },
      _min: { createdAt: true },
    }),
    // Offene Bewerbungen mit Bewertungen (für „braucht noch Prüfer“)
    s["rating.requiredRaters"] > 1
      ? db.application.findMany({
          where: { ...real, status: { in: [...open] } },
          select: { submittedAt: true, ratings: { select: { scores: true } } },
        })
      : Promise.resolve([]),
    // Angefragte Zweitmeinungen, die noch ausstehen
    db.reviewRequest.aggregate({
      where: { doneAt: null, application: { ...real, status: { in: [...open] } } },
      _count: true,
      _min: { createdAt: true },
    }),
    // Gespräche in den nächsten 24 Stunden
    db.application.count({ where: { ...real, status: "INTERVIEW", interviewAt: { gte: now, lte: new Date(now.getTime() + 24 * HOUR) } } }),
    // Im Gespräch-Status, aber noch ohne Termin
    db.application.aggregate({ where: { ...real, status: "INTERVIEW", interviewAt: null }, _count: true, _min: { firstReviewedAt: true } }),
  ]);

  const punkte: OverviewPoint[] = [
    point("Neue Bewerbungen", neu._count, "/team/bewerbungen?status=SUBMITTED", neu._min.submittedAt, now),
    point("Ungelesene Antworten von Bewerbern", unread.length, "/team/bewerbungen?flag=antwort", minDate(unread.map((u) => u._min.createdAt)), now),
  ];

  const required = s["rating.requiredRaters"];
  if (required > 1) {
    const missing = rating.filter((a) => a.ratings.filter((r) => hasScores(r.scores)).length < required);
    punkte.push(
      point(
        required === 2 ? "Brauchen noch eine zweite Bewertung" : `Brauchen noch Bewertungen (${required} Prüfer)`,
        missing.length,
        "/team/bewerbungen?status=SUBMITTED&status=IN_REVIEW&status=INTERVIEW",
        minDate(missing.map((a) => a.submittedAt)),
        now,
      ),
    );
  }

  punkte.push(
    point("Offene Zweitmeinungen", requests._count, "/team", requests._min.createdAt, now),
    point("Gespräch ohne Termin", noDate._count, "/team/bewerbungen?status=INTERVIEW", noDate._min.firstReviewedAt, now),
    point("Gespräche in den nächsten 24 h", interviews, "/team/termine", null, now, { ageCounts: false }),
  );

  const usage = await whitelistUsage(db, s["whitelist.limit"]);
  if (usage.limit > 0 || usage.waiting > 0) {
    const first = usage.waiting
      ? await db.application.findFirst({
          where: { ...real, status: "ACCEPTED", waitlistedAt: { not: null }, position: { type: { key: "whitelist" } } },
          orderBy: { waitlistedAt: "asc" },
          select: { waitlistedAt: true },
        })
      : null;
    // Warten auf einen freien Platz ist keine Team-Aufgabe → nie dringend
    punkte.push(point("Whitelist-Warteliste", usage.waiting, "/team/admin/bewerbungen", first?.waitlistedAt, now, { ageCounts: false }));
  }

  return { portal: "NV-Bewerbung", url: publicEnv.appUrl.replace(/\/+$/, ""), stand: now.toISOString(), punkte };
}
