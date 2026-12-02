import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptRoles, removeRolesOnAccept } from "@/lib/discord/roles";
import { mustWait, promotableCount, promotedText, waitlistText, whitelistEvent } from "@/lib/whitelist/waitlist";
import { deliverWebhook, signBody, tokenMatches, webhookUrl, apiToken } from "@/lib/whitelist/webhook";
import { disagreements, stdDev, summarizeRatings, type Criterion } from "@/lib/team/ratings";
import { ratersBlockText } from "@/lib/team/service";
import { statusHintFor } from "@/lib/applications/status";
import { KINDS } from "@/lib/kinds";
import { parseSettings } from "@/lib/settings";
import { executeJob, type OutboxJobLike } from "@/lib/discord/outbox";
import type { DiscordApi } from "@/lib/discord/client";
import { classifyRoute } from "@/lib/auth/routes";
import { HELP_IDS } from "@/lib/help";
import { CHANGELOG } from "@/lib/changelog";

const R1 = "111111111111111111";
const R2 = "222222222222222222";
const R3 = "333333333333333333";

describe("Whitelist-Automatik: Rollen pro Stelle", () => {
  it("Rolle der Stelle + weitere Rollen der Stelle + allgemeine Zusatzrollen, ohne Dubletten", () => {
    expect(acceptRoles({ acceptRoleId: R1, acceptExtraRoleIds: [R2, R1] }, `${R3}, ${R2}`)).toEqual([R1, R2, R3]);
  });
  it("ältere Stellen ohne neue Felder funktionieren weiter", () => {
    expect(acceptRoles({ acceptRoleId: R1 }, "")).toEqual([R1]);
    expect(acceptRoles({ acceptRoleId: null }, "")).toEqual([]);
  });
  it("ungültige IDs fallen raus", () => {
    expect(acceptRoles({ acceptRoleId: "abc", acceptExtraRoleIds: ["12", R2] }, "")).toEqual([R2]);
  });
  it("zu entfernende Rollen: nie eine, die gleichzeitig vergeben wird", () => {
    expect(removeRolesOnAccept({ acceptRemoveRoleIds: [R3, R1, R3] }, [R1])).toEqual([R3]);
    expect(removeRolesOnAccept({}, [R1])).toEqual([]);
  });
});

describe("Warteliste", () => {
  it("nur Whitelist, nur echte Bewerbungen, nur mit Grenze und wenn voll", () => {
    expect(mustWait({ kind: "whitelist", isTest: false, limit: 10, occupied: 10 })).toBe(true);
    expect(mustWait({ kind: "whitelist", isTest: false, limit: 10, occupied: 9 })).toBe(false);
    expect(mustWait({ kind: "whitelist", isTest: false, limit: 0, occupied: 500 })).toBe(false);
    expect(mustWait({ kind: "whitelist", isTest: true, limit: 1, occupied: 5 })).toBe(false);
    expect(mustWait({ kind: "team", isTest: false, limit: 1, occupied: 5 })).toBe(false);
    expect(mustWait({ kind: "beta", isTest: false, limit: 1, occupied: 5 })).toBe(false);
  });
  it("Nachrücken: so viele, wie Plätze frei sind – ohne Grenze alle", () => {
    expect(promotableCount(10, 8, 5)).toBe(2);
    expect(promotableCount(10, 10, 5)).toBe(0);
    expect(promotableCount(10, 12, 5)).toBe(0);
    expect(promotableCount(10, 2, 3)).toBe(3);
    expect(promotableCount(0, 50, 4)).toBe(4);
    expect(promotableCount(10, 0, 0)).toBe(0);
  });
  it("Texte nennen den Platz bzw. das Nachrücken", () => {
    expect(waitlistText("Jonas", 3)).toContain("Platz 3");
    expect(promotedText("Jonas")).toContain("nachgerückt");
  });
  it("Bewerber sieht im Dashboard seinen Platz", () => {
    expect(statusHintFor("ACCEPTED", KINDS.whitelist, 2)).toContain("Platz 2");
    expect(statusHintFor("ACCEPTED", KINDS.whitelist, null)).toBe(KINDS.whitelist.acceptedHint);
    expect(statusHintFor("IN_REVIEW", KINDS.whitelist, 4)).not.toContain("Platz");
  });
  it("Webhook-Ereignis enthält Discord-ID und Anzeigenamen", () => {
    const e = whitelistEvent("whitelist.added", { publicId: "NV-2026-0001", user: { discordId: R1, globalName: null, username: "jonas" }, position: { title: "Whitelist" } }, "waitlist", new Date("2026-12-02T10:00:00Z"));
    expect(e).toEqual({ event: "whitelist.added", at: "2026-12-02T10:00:00.000Z", discordId: R1, name: "jonas", publicId: "NV-2026-0001", position: "Whitelist", reason: "waitlist" });
  });
});

describe("Whitelist-Schnittstelle (Webhook/Export)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const event = { event: "whitelist.added" as const, at: "2026-12-02T10:00:00.000Z", discordId: R1, name: "Jonas", publicId: "NV-1", position: "Whitelist", reason: "accepted" as const };

  it("ohne Umgebungsvariablen aus", () => {
    expect(webhookUrl({})).toBeNull();
    expect(webhookUrl({ WHITELIST_WEBHOOK_URL: "ftp://x" })).toBeNull();
    expect(apiToken({ WHITELIST_API_TOKEN: "kurz" })).toBeNull();
    expect(apiToken({ WHITELIST_API_TOKEN: "a".repeat(32) })).toBe("a".repeat(32));
  });

  it("Signatur ist HMAC-SHA256 über den Body", () => {
    expect(signBody("{}", "geheim-geheim-geheim")).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(signBody("{}", "geheim-geheim-geheim")).not.toBe(signBody("{ }", "geheim-geheim-geheim"));
  });

  it("Export-Token: nur exakt passend, mit oder ohne „Bearer“", () => {
    const t = "x".repeat(32);
    expect(tokenMatches(`Bearer ${t}`, t)).toBe(true);
    expect(tokenMatches(t, t)).toBe(true);
    expect(tokenMatches(`Bearer ${t}y`, t)).toBe(false);
    expect(tokenMatches(null, t)).toBe(false);
    expect(tokenMatches(`Bearer ${t}`, null)).toBe(false);
  });

  it("Export ist eine öffentliche Route (Schutz über das Token im Handler)", () => {
    expect(classifyRoute("/api/whitelist")).toBe("public");
  });

  it("zustellen: signiert, 2xx = ok, 5xx = erneut versuchen, 4xx = endgültig", async () => {
    const env = { WHITELIST_WEBHOOK_URL: "https://game.example/hook", WHITELIST_API_TOKEN: "t".repeat(32) };
    const ok = vi.fn(async () => new Response(null, { status: 204 }));
    expect(await deliverWebhook(event, { env, fetchImpl: ok as unknown as typeof fetch })).toEqual({ ok: true, status: 204 });
    const [url, init] = (ok.mock.calls[0] as unknown as [string, RequestInit]);
    expect(url).toBe("https://game.example/hook");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-nv-signature"]).toBe(signBody(init.body as string, env.WHITELIST_API_TOKEN));
    expect(headers["x-nv-event"]).toBe("whitelist.added");

    const down = vi.fn(async () => new Response("x", { status: 503 }));
    expect(await deliverWebhook(event, { env, fetchImpl: down as unknown as typeof fetch })).toMatchObject({ ok: false, retryable: true });
    const nope = vi.fn(async () => new Response("x", { status: 400 }));
    expect(await deliverWebhook(event, { env, fetchImpl: nope as unknown as typeof fetch })).toMatchObject({ ok: false, retryable: false });
    const offline = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await deliverWebhook(event, { env, fetchImpl: offline as unknown as typeof fetch })).toMatchObject({ ok: false, retryable: true });
  });

  it("Outbox: Webhook-Job wird wiederholt bzw. bei Testbewerbern übersprungen", async () => {
    vi.stubEnv("WHITELIST_WEBHOOK_URL", "https://game.example/hook");
    const fetchMock = vi.fn(async () => new Response("x", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    const job: OutboxJobLike = { id: "j1", type: "WEBHOOK", payload: { type: "WEBHOOK", event }, attempts: 0, maxAttempts: 5, messageId: null, applicationId: "a1" };
    const now = new Date("2026-12-02T10:00:00Z");
    const out = await executeJob(job, {} as DiscordApi, () => now);
    expect(out.kind).toBe("retry");
    const last = await executeJob({ ...job, attempts: 4 }, {} as DiscordApi, () => now);
    expect(last.kind).toBe("failed");
    fetchMock.mockClear();
    const test = await executeJob({ ...job, payload: { type: "WEBHOOK", event: { ...event, discordId: "000000000000000001" } } }, {} as DiscordApi, () => now);
    expect(test.kind).toBe("done");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("Bewertungsbogen: Durchschnitt und Abweichung", () => {
  const crit: Criterion[] = [
    { key: "a", label: "A", hint: "" },
    { key: "b", label: "B", hint: "" },
  ];
  it("Standardabweichung erst ab zwei Werten", () => {
    expect(stdDev([3])).toBeNull();
    expect(stdDev([2, 4])).toBe(1);
    expect(stdDev([1, 5])).toBe(2);
  });
  it("pro Kriterium: Schnitt, Spanne, Abweichung – insgesamt über die Prüfer-Schnitte", () => {
    const s = summarizeRatings([{ scores: { a: 1, b: 4 } }, { scores: { a: 5, b: 4 } }], crit);
    expect(s.raters).toBe(2);
    expect(s.perCriterion.a).toEqual({ avg: 3, count: 2, spread: 4, sd: 2 });
    expect(s.perCriterion.b).toEqual({ avg: 4, count: 2, spread: 0, sd: 0 });
    expect(s.overall).toBe(3.5);
    expect(s.overallSpread).toBe(2);
    expect(s.overallSd).toBe(1);
    expect(disagreements(s, 2)).toEqual(["a"]);
    expect(disagreements(s, 5)).toEqual([]);
  });
  it("ein Prüfer: keine Abweichung, leere Bögen zählen nicht", () => {
    const s = summarizeRatings([{ scores: { a: 4 } }, { scores: {} }], crit);
    expect(s.raters).toBe(1);
    expect(s.perCriterion.a.spread).toBeNull();
    expect(s.overallSd).toBeNull();
    expect(disagreements(s, 1)).toEqual([]);
  });
});

describe("Zwei Prüfer pro Bewerbung", () => {
  it("Hürde vor Gespräch und Annahme", () => {
    expect(ratersBlockText(1, 2, "INTERVIEW")).toContain("Gespräch erst nach 2 Prüfern");
    expect(ratersBlockText(0, 2, "ACCEPTED")).toContain("Annahme erst nach 2 Prüfern");
    expect(ratersBlockText(0, 2)).toContain("noch niemand");
    expect(ratersBlockText(2, 2)).toBeNull();
    expect(ratersBlockText(0, 1)).toBeNull();
    expect(ratersBlockText(0, 0)).toBeNull();
  });
});

describe("Neue Einstellungen", () => {
  it("Standardwerte", () => {
    const s = parseSettings([]);
    expect(s["rating.requiredRaters"]).toBe(2);
    expect(s["rating.disagreeAt"]).toBe(2);
    expect(s["whitelist.limit"]).toBe(0);
    expect(s["interview.applicantReminderMinutes"]).toBe(60);
  });
  it("ungültige Werte fallen auf den Standard zurück", () => {
    const s = parseSettings([
      { key: "whitelist.limit", value: -3 },
      { key: "rating.requiredRaters", value: 9 },
    ]);
    expect(s["whitelist.limit"]).toBe(0);
    expect(s["rating.requiredRaters"]).toBe(2);
  });
});

describe("Hilfe & Changelog", () => {
  it("Begriff „Warteliste“ existiert", () => {
    expect(HELP_IDS).toContain("warteliste");
  });
  it("neuer Changelog-Eintrag steht oben", () => {
    expect(CHANGELOG[0].id).toBe("v1.6");
    expect(CHANGELOG[0].items.length).toBeGreaterThan(3);
  });
});
