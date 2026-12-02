import { describe, expect, it } from "vitest";
import { overviewToken, point, URGENT_AFTER_MS } from "@/lib/team/overview";
import { tokenMatches } from "@/lib/whitelist/webhook";
import { classifyRoute } from "@/lib/auth/routes";
import { CHANGELOG } from "@/lib/changelog";

const NOW = new Date("2026-12-02T12:00:00Z");
const BASE = "https://bewerbung.nordverkehr.xyz";

describe("Team-Übersicht: Punkte", () => {
  it("Zahl, Link und ältester offener Punkt", () => {
    const old = new Date(NOW.getTime() - 5 * 3_600_000);
    expect(point("Neue Bewerbungen", 4, "/team/bewerbungen?status=SUBMITTED", old, NOW, { base: BASE })).toEqual({
      label: "Neue Bewerbungen",
      anzahl: 4,
      href: `${BASE}/team/bewerbungen?status=SUBMITTED`,
      aeltestesSeit: old.toISOString(),
      dringend: false,
    });
  });

  it("dringend erst, wenn älter als 48 h", () => {
    const at = (ms: number) => point("x", 1, "/team", new Date(NOW.getTime() - ms), NOW, { base: BASE }).dringend;
    expect(at(URGENT_AFTER_MS)).toBe(false);
    expect(at(URGENT_AFTER_MS + 60_000)).toBe(true);
  });

  it("ohne offene Punkte: kein Datum, nie dringend", () => {
    const p = point("x", 0, "/team", new Date(0), NOW, { base: BASE });
    expect(p.aeltestesSeit).toBeNull();
    expect(p.dringend).toBe(false);
  });

  it("Alter zählt nicht, wo es keine Team-Aufgabe ist (Warteliste, kommende Gespräche)", () => {
    expect(point("Warteliste", 3, "/team/admin/bewerbungen", new Date(0), NOW, { base: BASE, ageCounts: false }).dringend).toBe(false);
  });

  it("Link ohne doppelten Schrägstrich", () => {
    expect(point("x", 1, "/team", null, NOW, { base: `${BASE}/` }).href).toBe(`${BASE}/team`);
  });
});

describe("Team-Übersicht: Zugang", () => {
  it("Token erst ab 16 Zeichen, sonst aus", () => {
    expect(overviewToken({})).toBeNull();
    expect(overviewToken({ TEAM_UEBERSICHT_TOKEN: "kurz" })).toBeNull();
    expect(overviewToken({ TEAM_UEBERSICHT_TOKEN: "  abcdefghijklmnop  " })).toBe("abcdefghijklmnop");
  });

  it("nur mit passendem Bearer-Token", () => {
    const t = "abcdefghijklmnop";
    expect(tokenMatches(`Bearer ${t}`, t)).toBe(true);
    expect(tokenMatches(`Bearer ${t}x`, t)).toBe(false);
    expect(tokenMatches(null, t)).toBe(false);
  });

  it("Route ist ohne Login erreichbar (Schutz per Token)", () => {
    expect(classifyRoute("/api/team-uebersicht")).toBe("public");
  });

  it("Changelog erwähnt die Team-Übersicht", () => {
    expect(CHANGELOG.some((c) => c.items.some((i) => i.text.includes("Team-Übersicht")))).toBe(true);
  });
});
