/**
 * DMs geschlossen → Hinweis mit Frist, danach automatische Absage.
 *
 * Kommt die Bestätigungs-DM nicht an (Discord 50007 bzw. 50278 „no mutual guilds“ – so antwortet Discord, wenn Server-DMs aus sind), legt der Bot im Stellen-Kanal (Einstellung „discord.jobsChannelId“) einen
 * privaten Thread an, holt den Bewerber dazu und erklärt, wie man DMs öffnet. Die Erwähnung im Thread
 * kommt auch bei geschlossenen DMs an; andere sehen nicht, wer sich beworben hat.
 *
 *  - Während der Frist versucht der Worker alle paar Minuten eine kurze DM. Klappt sie, ist alles gut:
 *    Frist weg, liegengebliebene DMs (Bestätigung, Team-Nachrichten) gehen raus, Thread wird geschlossen.
 *  - Knopf „DMs sind offen – prüfen“ (Thread) bzw. im Portal prüft sofort.
 *  - Frist abgelaufen und DMs noch zu → automatisch abgelehnt (Grund „DMs geschlossen“, ohne Sperrfrist).
 *  - Das Team kann den Hinweis pro Bewerbung einmal von Hand auslösen (z. B. wenn später eine DM scheitert).
 *
 * Gilt für alle Arten (Team, Whitelist, Beta) – Tickets gibt es in diesem Portal nicht. Frist: Einstellung
 * „applications.dmDeadlineHours“ (0 = aus).
 */
import type { RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import type { ApplicationStatus, PrismaClient } from "@prisma/client";
import { classifyDiscordError, getDiscordApi, type DiscordApi } from "@/lib/discord/client";
import { isTestDiscordId } from "@/lib/discord/test-ids";
import { kindOf, type KindKey } from "@/lib/kinds";

export const DM_DEADLINE_KINDS: readonly KindKey[] = ["team", "whitelist", "beta"];
/** Solange die Frist läuft: so oft (höchstens) eine Test-DM */
export const PROBE_EVERY_MS = 5 * 60_000;
/** Knopf „prüfen“: nicht öfter als alle … */
export const PROBE_BUTTON_MIN_MS = 20_000;
export const DM_CHECK_PREFIX = "nv:dmcheck:";
const OPEN: ApplicationStatus[] = ["SUBMITTED", "IN_REVIEW", "INTERVIEW"];
/** Automatisch abgelehnt wird nur vor dem Gespräch (danach entscheidet das Team selbst). */
const REJECTABLE: ApplicationStatus[] = ["SUBMITTED", "IN_REVIEW"];

export const dmCheckCustomId = (applicationId: string) => `${DM_CHECK_PREFIX}${applicationId}`;
export function parseDmCheckId(customId: string): string | null {
  if (!customId.startsWith(DM_CHECK_PREFIX)) return null;
  const id = customId.slice(DM_CHECK_PREFIX.length);
  return /^[a-z0-9]{10,40}$/i.test(id) ? id : null;
}

const unix = (d: Date) => Math.floor(d.getTime() / 1000);

/** Link „App zu meinen Apps hinzufügen“ – danach kommen Bot-DMs auch bei geschlossenen Server-DMs an. */
export const appInstallUrl = (clientId: string | null | undefined) =>
  clientId && /^\d{15,25}$/.test(clientId) ? `https://discord.com/oauth2/authorize?client_id=${clientId}&integration_type=1&scope=applications.commands` : null;

/** Hinweis im privaten Thread (rein, für Tests). */
export function dmNoticeMessage(p: {
  discordId: string;
  publicId: string | null;
  position: string;
  deadline: Date;
  appUrl: string;
  applicationId: string;
  installUrl?: string | null;
}): RESTPostAPIChannelMessageJSONBody {
  const t = unix(p.deadline);
  return {
    content: [
      `<@${p.discordId}> Hey! Wir konnten dir keine Direktnachricht schicken – deine DMs sind zu.`,
      `Über DMs läuft alles zu deiner Bewerbung **${p.publicId ?? ""}** (${p.position}): Rückfragen, Gesprächstermin und Entscheidung.`,
      "",
      "**So machst du deine DMs auf**",
      "• PC: Rechtsklick auf den Nordverkehr-Server → **Privatsphäre-Einstellungen** → **Direktnachrichten** einschalten",
      "• Handy: Servername antippen → **Mehr** (⋯) → **Privatsphäre-Einstellungen** → **Direktnachrichten** einschalten",
      ...(p.installUrl ? ["• Oder ohne Einstellungen: unsere App mit „**App hinzufügen**“ zu deinen Apps hinzufügen – dann kommen unsere DMs immer an"] : []),
      "",
      `⏰ Sind deine DMs bis **<t:${t}:t>** (<t:${t}:R>) nicht offen, wird die Bewerbung automatisch abgelehnt. Danach kannst du dich aber direkt neu bewerben.`,
      "Wenn du sie aufgemacht hast, drück einfach auf den Knopf. 👇",
    ].join("\n"),
    allowed_mentions: { users: [p.discordId] },
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: "DMs sind offen – jetzt prüfen", emoji: { name: "✅" }, custom_id: dmCheckCustomId(p.applicationId) },
          ...(p.installUrl ? [{ type: 2, style: 5, label: "App hinzufügen", emoji: { name: "📲" }, url: p.installUrl }] : []),
          { type: 2, style: 5, label: "Zur Bewerbung", url: `${p.appUrl}/dashboard/${p.applicationId}` },
        ],
      },
    ],
  };
}

export const probeMessage = (publicId: string | null): RESTPostAPIChannelMessageJSONBody => ({
  content: `✅ Deine DMs sind offen – danke! Deine Bewerbung **${publicId ?? ""}** läuft ganz normal weiter. Nachrichten vom Team bekommst du ab jetzt hier.`,
});

export type DeadlineStep = "close" | "probe" | "wait";

/** Was ist bei einer laufenden Frist jetzt zu tun? (rein, für Tests) */
export function deadlineStep(app: { status: ApplicationStatus; dmDeadlineAt: Date; dmProbeAt: Date | null }, now: Date): DeadlineStep {
  if (!OPEN.includes(app.status)) return "close";
  if (now >= app.dmDeadlineAt) return "probe"; // letzter Versuch vor der Absage
  if (!app.dmProbeAt || now.getTime() - app.dmProbeAt.getTime() >= PROBE_EVERY_MS) return "probe";
  return "wait";
}

export interface NoticeCandidate {
  status: ApplicationStatus;
  kind: KindKey;
  isTest: boolean;
  discordId: string;
  dmDeadlineAt: Date | null;
  dmNoticeAt: Date | null;
  dmNoticeManualAt: Date | null;
}

/** Darf der Hinweis jetzt gestartet werden? null = ja, sonst der Grund (rein, für Tests). */
export function noticeBlockReason(app: NoticeCandidate, mode: "auto" | "manual", hours: number): string | null {
  if (hours <= 0) return "Die Frist bei geschlossenen DMs ist ausgeschaltet (Admin → Bewerbungen & Ablauf).";
  if (!DM_DEADLINE_KINDS.includes(app.kind)) return "Für diese Art gibt es keine DM-Frist.";
  if (!OPEN.includes(app.status)) return "Die Bewerbung ist nicht mehr offen.";
  if (app.isTest || isTestDiscordId(app.discordId)) return "Testbewerbung – kein Hinweis.";
  if (app.dmDeadlineAt) return "Die Frist läuft schon.";
  if (mode === "manual" && app.dmNoticeManualAt) return "Den Hinweis hat das Team für diese Bewerbung schon einmal ausgelöst.";
  if (mode === "auto" && app.dmNoticeAt) return "Der Hinweis wurde schon verschickt.";
  return null;
}

type Db = PrismaClient;

const appSelect = {
  id: true,
  publicId: true,
  status: true,
  isTest: true,
  dmDeadlineAt: true,
  dmNoticeAt: true,
  dmNoticeManualAt: true,
  dmNoticeThreadId: true,
  dmProbeAt: true,
  confirmationDmStatus: true,
  user: { select: { discordId: true } },
  position: { select: { title: true, type: { select: { key: true } } } },
} as const;

async function loadApp(db: Db, id: string) {
  return db.application.findUnique({ where: { id }, select: appSelect });
}
type App = NonNullable<Awaited<ReturnType<typeof loadApp>>>;

async function log(text: string, applicationId: string, tone?: "warn") {
  const { botLog } = await import("@/lib/discord/botlog");
  const { publicEnv } = await import("@/lib/env");
  await botLog(text, { applicationId, tone, url: `${publicEnv.appUrl}/team/bewerbungen/${applicationId}` }).catch(() => null);
}

/**
 * Hinweis im privaten Thread + Frist starten. `auto` = nach gescheiterter Bestätigungs-DM,
 * `manual` = Team-Knopf (einmal pro Bewerbung).
 */
export async function startDmNotice(
  db: Db,
  applicationId: string,
  opts: { mode: "auto" } | { mode: "manual"; actorId: string; actorName: string },
  api: DiscordApi = getDiscordApi(),
  now = new Date(),
): Promise<{ ok: true; deadline: Date } | { ok: false; error: string }> {
  const { getSettings } = await import("@/lib/settings");
  const { env, publicEnv } = await import("@/lib/env");
  const s = await getSettings();
  const hours = s["applications.dmDeadlineHours"];
  const app = await loadApp(db, applicationId);
  if (!app) return { ok: false, error: "Bewerbung nicht gefunden." };
  const block = noticeBlockReason(
    { status: app.status, kind: kindOf(app.position.type.key).key, isTest: app.isTest, discordId: app.user.discordId, dmDeadlineAt: app.dmDeadlineAt, dmNoticeAt: app.dmNoticeAt, dmNoticeManualAt: app.dmNoticeManualAt },
    opts.mode,
    hours,
  );
  if (block) return { ok: false, error: block };
  const channelId = s["discord.jobsChannelId"];
  if (!channelId) return { ok: false, error: "Kein Stellen-Kanal eingerichtet (Admin → Discord) – dort landet der private Hinweis-Thread." };
  if (!api.createPrivateThread || !api.addThreadMember) return { ok: false, error: "Discord-Anbindung kann keine privaten Threads." };

  const deadline = new Date(now.getTime() + hours * 3_600_000);
  // Atomar reservieren: zwei gleichzeitige Auslöser starten nie zwei Hinweise
  const claimed = await db.application.updateMany({
    where: { id: app.id, dmDeadlineAt: null, ...(opts.mode === "manual" ? { dmNoticeManualAt: null } : { dmNoticeAt: null }) },
    data: {
      dmDeadlineAt: deadline,
      dmNoticeAt: now,
      // Automatisch: die DM ist gerade gescheitert → nächster Versuch in ein paar Minuten. Von Hand: gleich prüfen.
      dmProbeAt: opts.mode === "auto" ? now : null,
      ...(opts.mode === "manual" ? { dmNoticeManualAt: now } : {}),
    },
  });
  if (claimed.count !== 1) return { ok: false, error: "Der Hinweis läuft schon." };

  let threadId: string | null = null;
  try {
    threadId = await api.createPrivateThread(channelId, `DMs öffnen · ${app.publicId ?? "Bewerbung"}`, 1440);
    await api.addThreadMember(threadId, app.user.discordId);
    await api.postMessage(
      threadId,
      dmNoticeMessage({
        discordId: app.user.discordId,
        publicId: app.publicId,
        position: app.position.title,
        deadline,
        appUrl: publicEnv.appUrl,
        applicationId: app.id,
        installUrl: appInstallUrl(env().AUTH_DISCORD_ID),
      }),
    );
  } catch (err) {
    const e = classifyDiscordError(err);
    if (threadId) await api.closeThread?.(threadId).catch(() => {});
    // Zurücksetzen – ohne zugestellten Hinweis keine Frist (von Hand darf das Team es dann erneut versuchen)
    await db.application.update({
      where: { id: app.id },
      data: { dmDeadlineAt: null, dmNoticeAt: app.dmNoticeAt, dmProbeAt: app.dmProbeAt, ...(opts.mode === "manual" ? { dmNoticeManualAt: null } : {}) },
    });
    await log(`⚠️ **${app.publicId}**: Hinweis „DMs öffnen“ konnte nicht im Stellen-Kanal <#${channelId}> gepostet werden – ${e.message.slice(0, 200)}`, app.id, "warn");
    return { ok: false, error: `Discord hat den Hinweis nicht angenommen: ${e.message.slice(0, 160)}` };
  }
  await db.application.update({ where: { id: app.id }, data: { dmNoticeThreadId: threadId } });
  const by = opts.mode === "manual" ? `von ${opts.actorName}` : "automatisch";
  await log(
    `📭 **${app.publicId}** (${app.position.title}): DMs zu → Hinweis im privaten Thread in <#${channelId}> (${by}). Frist bis <t:${unix(deadline)}:t>, danach automatische Absage.`,
    app.id,
  );
  return { ok: true, deadline };
}

/** Test-DM. true = zugestellt, false = DMs (noch) zu. Wirft bei anderen Fehlern. */
async function probe(api: DiscordApi, app: App): Promise<boolean> {
  try {
    const ch = await api.openDm(app.user.discordId);
    await api.postMessage(ch, probeMessage(app.publicId));
    return true;
  } catch (err) {
    const e = classifyDiscordError(err);
    if (e.kind === "dm_closed") return false;
    throw e;
  }
}

/** Thread-Posts nach Discord: im Worker sofort, bei Knöpfen nach der Antwort (Discord wartet nur 3 s). */
export type Later = (fn: () => Promise<void>) => void | Promise<void>;
const NOW: Later = (fn) => fn();

async function postAndClose(api: DiscordApi, threadId: string | null, text: string) {
  if (!threadId) return;
  await api.postMessage(threadId, { content: text, allowed_mentions: { parse: [] } }).catch(() => {});
  await api.closeThread?.(threadId).catch(() => {});
}

/** DMs sind offen: Frist weg, liegengebliebene DMs erneut zustellen, Thread schließen. */
async function resolve(db: Db, api: DiscordApi, app: App, now: Date, later: Later) {
  const done = await db.application.updateMany({ where: { id: app.id, dmDeadlineAt: { not: null } }, data: { dmDeadlineAt: null, dmProbeAt: now } });
  if (done.count !== 1) return;
  // Gescheiterte DMs dieser Bewerbung (Bestätigung, Team-Nachrichten) noch einmal schicken
  const failed = await db.outboxJob.findMany({ where: { applicationId: app.id, type: "DM", status: "FAILED" }, select: { id: true, messageId: true, payload: true } });
  const retry = failed.filter((j) => (j.payload as { purpose?: string }).purpose !== "notify" && (j.payload as { purpose?: string }).purpose !== "digest");
  if (retry.length) {
    await db.outboxJob.updateMany({ where: { id: { in: retry.map((j) => j.id) } }, data: { status: "PENDING", runAt: now, attempts: 0, lockedAt: null } });
    const msgIds = retry.map((j) => j.messageId).filter((x): x is string => !!x);
    if (msgIds.length) await db.message.updateMany({ where: { id: { in: msgIds } }, data: { deliveryStatus: "PENDING", deliveryError: null } });
  }
  if (app.confirmationDmStatus === "DM_CLOSED" && !retry.some((j) => (j.payload as { purpose?: string }).purpose === "confirmation")) {
    await db.application.update({ where: { id: app.id }, data: { confirmationDmStatus: "SENT" } });
  }
  await later(() => postAndClose(api, app.dmNoticeThreadId, "✅ Danke, deine DMs sind offen – alles läuft normal weiter. Diesen Thread brauchst du nicht mehr."));
  await log(`📬 **${app.publicId}**: DMs jetzt offen – Frist beendet${retry.length ? `, ${retry.length} liegengebliebene DM(s) werden zugestellt` : ""}.`, app.id);
}

/** Frist abgelaufen, DMs noch zu → automatisch ablehnen (vor dem Gespräch). */
async function expire(db: Db, api: DiscordApi, app: App, hours: number, later: Later) {
  const cleared = await db.application.updateMany({ where: { id: app.id, dmDeadlineAt: { not: null } }, data: { dmDeadlineAt: null } });
  if (cleared.count !== 1) return;
  if (!REJECTABLE.includes(app.status)) {
    await later(() => postAndClose(api, app.dmNoticeThreadId, "ℹ️ Die Frist ist abgelaufen. Das Team meldet sich bei dir – mach am besten trotzdem deine DMs auf."));
    await log(`⏰ **${app.publicId}**: DM-Frist abgelaufen, DMs noch zu – schon im Gespräch, daher **nicht** automatisch abgelehnt.`, app.id, "warn");
    return;
  }
  const { publicEnv } = await import("@/lib/env");
  const { changeStatus } = await import("@/lib/team/service");
  const reason = `Deine DMs waren nach ${hours} Stunde${hours === 1 ? "" : "n"} noch geschlossen – ohne DMs können wir dich nicht erreichen.`;
  await changeStatus({ applicationId: app.id, to: "REJECTED", actorId: null, actorLabel: "Portal (DMs geschlossen)", reason, category: "DMS", note: "Automatisch: DMs geschlossen" });
  // Im Portal sichtbar (DM geht ja nicht)
  await db.message.create({
    data: {
      applicationId: app.id,
      direction: "TEAM_TO_APPLICANT",
      asTeam: true,
      body: `Leider mussten wir deine Bewerbung automatisch ablehnen: ${reason}\n\nMach deine DMs auf (Rechtsklick auf den Nordverkehr-Server → Privatsphäre-Einstellungen → Direktnachrichten – oder unsere App über den Discord-Login zu deinen Apps hinzufügen) – dann kannst du dich direkt neu bewerben, ohne Sperrfrist.`,
      deliveryStatus: "NOT_SENT",
    },
  });
  await later(() =>
    postAndClose(
      api,
      app.dmNoticeThreadId,
      `❌ Deine DMs waren nach ${hours} Stunde${hours === 1 ? "" : "n"} noch zu – deshalb wurde die Bewerbung **${app.publicId ?? ""}** automatisch abgelehnt.\nKein Drama: Mach deine DMs auf und bewirb dich einfach neu (keine Sperrfrist): ${publicEnv.appUrl}/dashboard`,
    ),
  );
}

/** Eine laufende Frist bearbeiten. `force` = sofort prüfen (Knopf). */
async function step(db: Db, api: DiscordApi, app: App, hours: number, now: Date, force = false, later: Later = NOW): Promise<"open" | "closed" | "expired" | "closedThread" | "waiting"> {
  if (!app.dmDeadlineAt) return "closedThread";
  const next = force ? (OPEN.includes(app.status) ? "probe" : "close") : deadlineStep({ status: app.status, dmDeadlineAt: app.dmDeadlineAt, dmProbeAt: app.dmProbeAt }, now);
  if (next === "wait") return "waiting";
  if (next === "close") {
    // Zurückgezogen oder vom Team entschieden → Frist und Thread beenden
    await db.application.update({ where: { id: app.id }, data: { dmDeadlineAt: null } });
    await later(() => postAndClose(api, app.dmNoticeThreadId, "ℹ️ Deine Bewerbung ist abgeschlossen – dieser Thread wird geschlossen."));
    return "closedThread";
  }
  await db.application.update({ where: { id: app.id }, data: { dmProbeAt: now } });
  if (await probe(api, app)) {
    await resolve(db, api, app, now, later);
    return "open";
  }
  if (now >= app.dmDeadlineAt) {
    await expire(db, api, app, hours, later);
    return "expired";
  }
  return "closed";
}

/** Worker (jede Minute): alle laufenden Fristen. */
export async function runDmDeadlines(db: Db, api: DiscordApi = getDiscordApi(), now = new Date()) {
  const due = await db.application.findMany({ where: { dmDeadlineAt: { not: null } }, select: appSelect, orderBy: { dmDeadlineAt: "asc" }, take: 50 });
  if (!due.length) return 0;
  const { getSettings } = await import("@/lib/settings");
  const hours = (await getSettings())["applications.dmDeadlineHours"];
  let n = 0;
  for (const app of due) {
    try {
      const r = await step(db, api, app, hours, now);
      if (r !== "waiting" && r !== "closed") n++;
    } catch (e) {
      console.error("[dm-deadline]", app.publicId, e);
    }
  }
  return n;
}

/** Bewerber drückt „DMs sind offen – prüfen“ (Discord-Thread oder Portal). Nur die eigene Bewerbung. */
export async function checkDmNow(
  db: Db,
  applicationId: string,
  owner: { discordId?: string; userId?: string },
  opts: { later?: Later; api?: DiscordApi; now?: Date } = {},
): Promise<string> {
  const api = opts.api ?? getDiscordApi();
  const now = opts.now ?? new Date();
  const app = await db.application.findFirst({
    where: { id: applicationId, ...(owner.userId ? { userId: owner.userId } : { user: { discordId: owner.discordId ?? "-" } }) },
    select: appSelect,
  });
  if (!app) return "Das ist nicht deine Bewerbung.";
  if (!app.dmDeadlineAt) return "Für diese Bewerbung läuft gerade keine DM-Frist – alles gut.";
  if (app.dmProbeAt && now.getTime() - app.dmProbeAt.getTime() < PROBE_BUTTON_MIN_MS) return "Gerade eben geprüft – versuch es in ein paar Sekunden noch mal.";
  const { getSettings } = await import("@/lib/settings");
  const hours = (await getSettings())["applications.dmDeadlineHours"];
  try {
    const r = await step(db, api, app, hours, now, true, opts.later ?? NOW);
    if (r === "open") return "✅ Passt – deine DMs sind offen. Du hast gerade eine DM von uns bekommen.";
    if (r === "expired") return "❌ Die Frist ist leider abgelaufen. Mach deine DMs auf und bewirb dich einfach neu.";
    if (r === "closedThread") return "Deine Bewerbung ist schon abgeschlossen.";
    return "❌ Deine DMs sind noch zu. Rechtsklick auf den Nordverkehr-Server → Privatsphäre-Einstellungen → „Direktnachrichten“ einschalten (oder „App hinzufügen“), dann noch mal drücken.";
  } catch (e) {
    console.error("[dm-deadline] check", e);
    return "Discord hat gerade nicht geantwortet – versuch es gleich noch mal.";
  }
}
