import { beforeEach, describe, expect, it, vi } from "vitest";

const changeStatus = vi.fn(async (..._a: unknown[]) => ({ jobIds: [] }));
const botLog = vi.fn(async (..._a: unknown[]) => null);
let settings = { "applications.dmDeadlineHours": 2, "discord.jobsChannelId": "111111111111111111" };
vi.mock("@/lib/settings", () => ({ getSettings: async () => settings }));
vi.mock("@/lib/discord/botlog", () => ({ botLog: (...a: unknown[]) => botLog(...a), esc: (s: string) => s }));
vi.mock("@/lib/team/service", () => ({ changeStatus: (...a: unknown[]) => changeStatus(...a) }));
vi.mock("@/lib/env", () => ({ publicEnv: { appUrl: "https://portal.test" }, env: () => ({}) }));

import { DiscordRequestError, type DiscordApi } from "@/lib/discord/client";
import {
  appInstallUrl,
  checkDmNow,
  deadlineStep,
  dmCheckCustomId,
  dmNoticeMessage,
  noticeBlockReason,
  parseDmCheckId,
  runDmDeadlines,
  startDmNotice,
  type NoticeCandidate,
} from "@/lib/applications/dm-deadline";
import { checkEligibility, type EligibilityInput } from "@/lib/applications/rules";
import type { PrismaClient } from "@prisma/client";

const H = 3_600_000;
const T0 = new Date("2026-12-02T18:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

// ── kleine Datenbank im Speicher (nur was dm-deadline braucht) ──
type Row = Record<string, unknown> & { id: string };
function fakeDb(apps: Row[], jobs: Row[] = [], messages: Row[] = []) {
  const match = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      if (k === "user") return (r.user as { discordId: string }).discordId === (v as { discordId: string }).discordId;
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const o = v as { not?: unknown; in?: unknown[] };
        if ("not" in o) return r[k] !== o.not && r[k] !== undefined;
        if ("in" in o) return o.in!.includes(r[k]);
      }
      return (r[k] ?? null) === v;
    });
  const table = (rows: Row[]) => ({
    findUnique: async ({ where }: { where: Record<string, unknown> }) => rows.find((r) => match(r, where)) ?? null,
    findFirst: async ({ where }: { where: Record<string, unknown> }) => rows.find((r) => match(r, where)) ?? null,
    findMany: async ({ where }: { where: Record<string, unknown> }) => rows.filter((r) => match(r, where)),
    update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => Object.assign(rows.find((r) => match(r, where))!, data),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const r = { id: `m${rows.length}`, ...data };
      rows.push(r);
      return r;
    },
  });
  return { db: { application: table(apps), outboxJob: table(jobs), message: table(messages) } as unknown as PrismaClient, apps, jobs, messages };
}

const app = (over: Partial<Row> = {}): Row => ({
  id: "app1234567890",
  publicId: "NV-2026-0007",
  status: "SUBMITTED",
  isTest: false,
  userId: "u1",
  dmDeadlineAt: null,
  dmNoticeAt: null,
  dmNoticeManualAt: null,
  dmNoticeThreadId: null,
  dmProbeAt: null,
  confirmationDmStatus: "DM_CLOSED",
  user: { discordId: "222222222222222222" },
  position: { title: "Stream-Mod", type: { key: "team" } },
  ...over,
});

function fakeApi(dmOpen: { value: boolean }) {
  const posts: { channel: string; body: { content?: string } }[] = [];
  const api: DiscordApi = {
    getMember: async () => null,
    openDm: async () => "dm1",
    postMessage: async (channel, body) => {
      if (channel === "dm1" && !dmOpen.value) throw new DiscordRequestError("Der Nutzer hat Direktnachrichten deaktiviert.", "dm_closed", 50007, 403);
      posts.push({ channel, body: body as { content?: string } });
      return "msg1";
    },
    editMessage: async () => {},
    deleteMessage: async () => {},
    addRole: async () => {},
    removeRole: async () => {},
    setNick: async () => {},
    startThread: async () => "t0",
    archiveThread: async () => {},
    createPrivateThread: vi.fn(async () => "thread1"),
    addThreadMember: vi.fn(async () => {}),
    closeThread: vi.fn(async () => {}),
  };
  return { api, posts };
}

beforeEach(() => {
  changeStatus.mockClear();
  botLog.mockClear();
  settings = { "applications.dmDeadlineHours": 2, "discord.jobsChannelId": "111111111111111111" };
});

describe("DM-Frist: Bausteine", () => {
  it("Knopf-ID hin und zurück, fremde IDs nicht", () => {
    expect(parseDmCheckId(dmCheckCustomId("abc1234567890"))).toBe("abc1234567890");
    expect(parseDmCheckId("nv:dmcheck:../x")).toBeNull();
    expect(parseDmCheckId("nv:claim:abc1234567890")).toBeNull();
  });

  it("Hinweis pingt nur den Bewerber, nennt Frist und hat Prüf-Knopf", () => {
    const m = dmNoticeMessage({ discordId: "222", publicId: "JT-1", position: "Mod", deadline: at(2 * H), appUrl: "https://p", applicationId: "abc1234567890" });
    expect(m.content).toContain("<@222>");
    expect(m.content).toContain(`<t:${Math.floor(at(2 * H).getTime() / 1000)}:t>`);
    expect(m.allowed_mentions).toEqual({ users: ["222"] });
    const buttons = (m.components![0] as { components: { custom_id?: string; url?: string }[] }).components;
    expect(buttons[0].custom_id).toBe("nv:dmcheck:abc1234567890");
    expect(buttons[1].url).toBe("https://p/dashboard/abc1234567890");
  });

  it("Knopf „App hinzufügen“ nur mit gültiger Client-ID", () => {
    expect(appInstallUrl("1277207027227164773")).toBe("https://discord.com/oauth2/authorize?client_id=1277207027227164773&integration_type=1&scope=applications.commands");
    expect(appInstallUrl(undefined)).toBeNull();
    expect(appInstallUrl("x&scope=bot")).toBeNull();
    const m = dmNoticeMessage({ discordId: "2", publicId: "JT-1", position: "Mod", deadline: at(H), appUrl: "https://p", applicationId: "abc1234567890", installUrl: appInstallUrl("1277207027227164773") });
    const buttons = (m.components![0] as { components: { label?: string; url?: string }[] }).components;
    expect(buttons.map((b) => b.label)).toEqual(["DMs sind offen – jetzt prüfen", "App hinzufügen", "Zur Bewerbung"]);
    expect(m.content).toContain("App hinzufügen");
  });

  it("Takt: alle 5 Minuten prüfen, bei Fristende immer, abgeschlossene schließen", () => {
    const base = { status: "SUBMITTED" as const, dmDeadlineAt: at(2 * H) };
    expect(deadlineStep({ ...base, dmProbeAt: at(0) }, at(60_000))).toBe("wait");
    expect(deadlineStep({ ...base, dmProbeAt: at(0) }, at(5 * 60_000))).toBe("probe");
    expect(deadlineStep({ ...base, dmProbeAt: null }, at(1000))).toBe("probe");
    expect(deadlineStep({ ...base, dmProbeAt: at(2 * H - 1000) }, at(2 * H))).toBe("probe");
    expect(deadlineStep({ ...base, status: "WITHDRAWN", dmProbeAt: null }, at(0))).toBe("close");
  });

  it("wann der Hinweis (nicht) startet", () => {
    const c: NoticeCandidate = { status: "SUBMITTED", kind: "team", isTest: false, discordId: "2", dmDeadlineAt: null, dmNoticeAt: null, dmNoticeManualAt: null };
    expect(noticeBlockReason(c, "auto", 2)).toBeNull();
    expect(noticeBlockReason(c, "auto", 0)).toMatch(/ausgeschaltet/);
    expect(noticeBlockReason({ ...c, kind: "support" as never }, "auto", 2)).toMatch(/keine DM-Frist/);
    expect(noticeBlockReason({ ...c, discordId: "0000123" }, "manual", 2)).toMatch(/Test/);
    expect(noticeBlockReason({ ...c, status: "REJECTED" }, "manual", 2)).toMatch(/nicht mehr offen/);
    expect(noticeBlockReason({ ...c, dmDeadlineAt: at(H) }, "manual", 2)).toMatch(/läuft schon/);
    // Team: genau einmal – auch nach einem automatischen Hinweis
    expect(noticeBlockReason({ ...c, dmNoticeAt: at(0) }, "manual", 2)).toBeNull();
    expect(noticeBlockReason({ ...c, dmNoticeAt: at(0) }, "auto", 2)).toMatch(/schon/);
    expect(noticeBlockReason({ ...c, dmNoticeManualAt: at(0) }, "manual", 2)).toMatch(/schon einmal/);
  });

  it("Absage wegen geschlossener DMs löst keine Sperrfrist aus", () => {
    const input = (cat: string | null): EligibilityInput => ({
      now: at(H),
      position: { id: "p", status: "OPEN", cooldownDays: null, minAge: null },
      settings: { cooldownDays: 30, minAge: 16 },
      previous: [{ id: "a", status: "REJECTED", decidedAt: at(0), rejectionCategory: cat }],
      activeBan: null,
    });
    expect(checkEligibility(input("DMS")).ok).toBe(true);
    expect(checkEligibility(input("ZEIT"))).toMatchObject({ ok: false, code: "cooldown" });
    expect(checkEligibility(input(null))).toMatchObject({ ok: false, code: "cooldown" });
  });
});

describe("DM-Frist: Ablauf", () => {
  it("startet: privater Thread im Stellen-Kanal, Bewerber dazu, Frist 2 h – nur einmal automatisch", async () => {
    const { db, apps } = fakeDb([app()]);
    const { api, posts } = fakeApi({ value: false });
    const r = await startDmNotice(db, "app1234567890", { mode: "auto" }, api, T0);
    expect(r).toEqual({ ok: true, deadline: at(2 * H) });
    expect(api.createPrivateThread).toHaveBeenCalledWith("111111111111111111", "DMs öffnen · NV-2026-0007", 1440);
    expect(api.addThreadMember).toHaveBeenCalledWith("thread1", "222222222222222222");
    expect(posts[0].channel).toBe("thread1");
    expect(apps[0]).toMatchObject({ dmDeadlineAt: at(2 * H), dmNoticeAt: T0, dmNoticeThreadId: "thread1" });
    expect((await startDmNotice(db, "app1234567890", { mode: "auto" }, api, T0)).ok).toBe(false);
  });

  it("ohne Kanal oder bei Discord-Fehler: keine Frist", async () => {
    settings = { ...settings, "discord.jobsChannelId": "" };
    const { db, apps } = fakeDb([app()]);
    const { api } = fakeApi({ value: false });
    expect((await startDmNotice(db, "app1234567890", { mode: "auto" }, api, T0)).ok).toBe(false);
    settings = { ...settings, "discord.jobsChannelId": "111111111111111111" };
    api.createPrivateThread = vi.fn(async () => {
      throw new DiscordRequestError("Fehlende Rechte", "forbidden", 50013, 403);
    });
    const r = await startDmNotice(db, "app1234567890", { mode: "manual", actorId: "t1", actorName: "Anna" }, api, T0);
    expect(r.ok).toBe(false);
    expect(apps[0]).toMatchObject({ dmDeadlineAt: null, dmNoticeManualAt: null });
  });

  it("DMs gehen auf → Frist weg, liegengebliebene DMs erneut, Thread zu, keine Absage", async () => {
    const { db, apps, jobs, messages } = fakeDb(
      [app()],
      [
        { id: "j1", applicationId: "app1234567890", type: "DM", status: "FAILED", messageId: null, payload: { purpose: "confirmation" } },
        { id: "j2", applicationId: "app1234567890", type: "DM", status: "FAILED", messageId: "msg9", payload: { purpose: "team_message" } },
      ],
      [{ id: "msg9", deliveryStatus: "DM_CLOSED" }],
    );
    const open = { value: false };
    const { api, posts } = fakeApi(open);
    await startDmNotice(db, "app1234567890", { mode: "auto" }, api, T0);
    // noch zu: nach 10 Minuten nichts passiert
    expect(await runDmDeadlines(db, api, at(10 * 60_000))).toBe(0);
    expect(apps[0].dmDeadlineAt).toEqual(at(2 * H));
    open.value = true;
    expect(await runDmDeadlines(db, api, at(20 * 60_000))).toBe(1);
    expect(apps[0].dmDeadlineAt).toBeNull();
    expect(jobs.map((j) => j.status)).toEqual(["PENDING", "PENDING"]);
    expect(messages[0].deliveryStatus).toBe("PENDING");
    expect(posts.some((p) => p.channel === "dm1")).toBe(true);
    expect(api.closeThread).toHaveBeenCalledWith("thread1");
    expect(changeStatus).not.toHaveBeenCalled();
  });

  it("Frist vorbei, DMs zu → automatisch abgelehnt (Grund DMS), Nachricht im Portal", async () => {
    const { db, apps, messages } = fakeDb([app()]);
    const { api } = fakeApi({ value: false });
    await startDmNotice(db, "app1234567890", { mode: "auto" }, api, T0);
    await runDmDeadlines(db, api, at(2 * H));
    expect(changeStatus).toHaveBeenCalledTimes(1);
    expect(changeStatus.mock.calls[0][0]).toMatchObject({ applicationId: "app1234567890", to: "REJECTED", actorId: null, category: "DMS" });
    expect(apps[0].dmDeadlineAt).toBeNull();
    expect(messages[0]).toMatchObject({ direction: "TEAM_TO_APPLICANT", deliveryStatus: "NOT_SENT" });
    // nicht doppelt
    await runDmDeadlines(db, api, at(3 * H));
    expect(changeStatus).toHaveBeenCalledTimes(1);
  });

  it("schon im Gespräch → bei Fristende nicht abgelehnt", async () => {
    const { db, apps } = fakeDb([app()]);
    const { api } = fakeApi({ value: false });
    await startDmNotice(db, "app1234567890", { mode: "auto" }, api, T0);
    apps[0].status = "INTERVIEW";
    await runDmDeadlines(db, api, at(2 * H));
    expect(changeStatus).not.toHaveBeenCalled();
    expect(apps[0].dmDeadlineAt).toBeNull();
  });

  it("zurückgezogen → Frist und Thread enden ohne Absage", async () => {
    const { db, apps } = fakeDb([app()]);
    const { api } = fakeApi({ value: false });
    await startDmNotice(db, "app1234567890", { mode: "auto" }, api, T0);
    apps[0].status = "WITHDRAWN";
    await runDmDeadlines(db, api, at(H));
    expect(apps[0].dmDeadlineAt).toBeNull();
    expect(changeStatus).not.toHaveBeenCalled();
  });

  it("Knopf „prüfen“: nur die eigene Bewerbung, nicht im Sekundentakt", async () => {
    const { db } = fakeDb([app()]);
    const open = { value: false };
    const { api } = fakeApi(open);
    await startDmNotice(db, "app1234567890", { mode: "manual", actorId: "t1", actorName: "Anna" }, api, T0);
    expect(await checkDmNow(db, "app1234567890", { discordId: "999" }, { api, now: at(60_000) })).toMatch(/nicht deine/);
    expect(await checkDmNow(db, "app1234567890", { discordId: "222222222222222222" }, { api, now: at(60_000) })).toMatch(/noch zu/);
    expect(await checkDmNow(db, "app1234567890", { discordId: "222222222222222222" }, { api, now: at(65_000) })).toMatch(/Gerade eben/);
    open.value = true;
    expect(await checkDmNow(db, "app1234567890", { userId: "u1" }, { api, now: at(120_000) })).toMatch(/Passt/);
    expect(await checkDmNow(db, "app1234567890", { userId: "u1" }, { api, now: at(180_000) })).toMatch(/keine DM-Frist/);
  });
});

describe("DM-Frist: Nordverkehr", () => {
  it("gilt für Team, Whitelist und Beta", async () => {
    const { DM_DEADLINE_KINDS } = await import("@/lib/applications/dm-deadline");
    expect([...DM_DEADLINE_KINDS].sort()).toEqual(["beta", "team", "whitelist"]);
  });
  it("Changelog und Hilfe erklären es", async () => {
    const { CHANGELOG } = await import("@/lib/changelog");
    const { HELP_IDS } = await import("@/lib/help");
    expect(CHANGELOG[0].id).toBe("v1.7");
    expect(HELP_IDS).toContain("dm-frist");
  });
});
