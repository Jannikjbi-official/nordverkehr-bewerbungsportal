/**
 * Whitelist-Grenze und Warteliste.
 *
 *  - Admin stellt die Grenze ein (Admin → Bewerbungen & Ablauf, `whitelist.limit`, 0 = unbegrenzt).
 *  - Belegt sind alle angenommenen Whitelist-Bewerbungen, die nicht auf der Warteliste stehen
 *    (Testbewerbungen zählen nie).
 *  - Ist die Grenze erreicht, bleibt eine Annahme „Angenommen“, aber mit `waitlistedAt`:
 *    noch keine Rollen, kein Webhook. Der Bewerber sieht im Portal seinen Platz.
 *  - Wird ein Platz frei (Annahme zurückgenommen, Grenze erhöht, Bewerbung gelöscht), rücken
 *    die Ersten der Warteliste der Reihe nach auf: Rollen, Webhook, DM + Portal-Nachricht, Bot-Log.
 *    Angestoßen nach jedem Statuswechsel, nach dem Speichern der Grenze und mit den Tagesaufgaben.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { enqueue, runOutbox } from "@/lib/discord/outbox-db";
import { botLog, esc } from "@/lib/discord/botlog";
import { env, publicEnv } from "@/lib/env";
import { buildApplicantMessage } from "@/lib/messages/embed";
import { getSettings, type Settings } from "@/lib/settings";
import { webhookUrl, type WhitelistEvent } from "@/lib/whitelist/webhook";

type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;

/** Nur Whitelist-Bewerbungen haben eine Grenze/Warteliste. */
export const isWhitelistKind = (key: string | null | undefined) => key === "whitelist";

const WHITELIST_WHERE = { position: { type: { key: "whitelist" } }, isTest: { not: true } } satisfies Prisma.ApplicationWhereInput;

/** Sperre für Annahme/Nachrücken, damit zwei gleichzeitige Annahmen die Grenze nicht überschreiten. */
export async function lockWhitelist(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(482917)`;
}

export async function whitelistUsage(db: Db, limit: number) {
  const [occupied, waiting] = await Promise.all([
    db.application.count({ where: { ...WHITELIST_WHERE, status: "ACCEPTED", waitlistedAt: null } }),
    db.application.count({ where: { ...WHITELIST_WHERE, status: "ACCEPTED", waitlistedAt: { not: null } } }),
  ]);
  return { limit, occupied, waiting, free: limit > 0 ? Math.max(0, limit - occupied) : null };
}

/** Kommt eine neue Annahme auf die Warteliste? (rein, für Tests) */
export function mustWait(opts: { kind: string; isTest: boolean; limit: number; occupied: number }) {
  return isWhitelistKind(opts.kind) && !opts.isTest && opts.limit > 0 && opts.occupied >= opts.limit;
}

/** Platz auf der Warteliste (1 = als Nächstes dran) – oder null. */
export async function waitlistPosition(db: Db, app: { id: string; waitlistedAt: Date | null; status: string }) {
  if (app.status !== "ACCEPTED" || !app.waitlistedAt) return null;
  const ahead = await db.application.count({
    where: {
      ...WHITELIST_WHERE,
      status: "ACCEPTED",
      OR: [{ waitlistedAt: { lt: app.waitlistedAt } }, { waitlistedAt: app.waitlistedAt, id: { lt: app.id } }],
    },
  });
  return ahead + 1;
}

/** Wie viele Plätze rücken nach? (rein, für Tests) */
export function promotableCount(limit: number, occupied: number, waiting: number) {
  if (waiting <= 0) return 0;
  if (limit <= 0) return waiting; // Grenze aufgehoben → alle
  return Math.max(0, Math.min(waiting, limit - occupied));
}

export function whitelistEvent(
  event: WhitelistEvent["event"],
  app: { publicId: string | null; user: { discordId: string; globalName: string | null; username: string }; position: { title: string } },
  reason: WhitelistEvent["reason"],
  now = new Date(),
): WhitelistEvent {
  return { event, at: now.toISOString(), discordId: app.user.discordId, name: app.user.globalName || app.user.username, publicId: app.publicId, position: app.position.title, reason };
}

/** Webhook-Ereignis einplanen (nur wenn eingerichtet). Gibt die Job-ID zurück oder null. */
export async function enqueueWhitelistWebhook(tx: Db, event: WhitelistEvent, applicationId: string) {
  if (!webhookUrl()) return null;
  const job = await enqueue({ type: "WEBHOOK", event }, { tx: tx as Tx, applicationId });
  return job.id;
}

export function waitlistText(name: string, position: number) {
  return (
    `Moin ${name},\n\n` +
    `deine Bewerbung ist **angenommen** – herzlichen Glückwunsch! Die Whitelist ist gerade allerdings voll, deshalb stehst du auf der **Warteliste auf Platz ${position}**.\n\n` +
    `Sobald ein Platz frei wird, rückst du automatisch nach: Du bekommst dann deine Rollen und eine Nachricht von uns. Deinen aktuellen Platz siehst du jederzeit im Portal.`
  );
}

export function promotedText(name: string) {
  return `Moin ${name},\n\nes ist ein Platz frei geworden: Du bist von der Warteliste **nachgerückt** und jetzt auf der Whitelist. Deine Rollen auf dem Discord bekommst du gleich automatisch.\n\nWillkommen in Hamburg!`;
}

/**
 * Freie Plätze mit der Warteliste füllen (älteste zuerst). Gibt die Zahl der
 * Nachgerückten zurück. Sicher bei parallelen Aufrufen (Sperre + bedingtes Update).
 */
export async function promoteFromWaitlist(db: PrismaClient, opts: { now?: Date; settings?: Settings } = {}) {
  const now = opts.now ?? new Date();
  const s = opts.settings ?? (await getSettings());
  const guildId = env().DISCORD_GUILD_ID;
  const jobIds: string[] = [];
  const promoted: string[] = [];

  await db.$transaction(async (tx) => {
    await lockWhitelist(tx);
    const usage = await whitelistUsage(tx, s["whitelist.limit"]);
    const n = promotableCount(usage.limit, usage.occupied, usage.waiting);
    if (!n) return;
    const next = await tx.application.findMany({
      where: { ...WHITELIST_WHERE, status: "ACCEPTED", waitlistedAt: { not: null } },
      orderBy: [{ waitlistedAt: "asc" }, { id: "asc" }],
      take: n,
      include: { user: true, position: true },
    });
    for (const app of next) {
      const res = await tx.application.updateMany({ where: { id: app.id, status: "ACCEPTED", waitlistedAt: { not: null } }, data: { waitlistedAt: null, waitlistPromotedAt: now } });
      if (!res.count) continue;
      promoted.push(app.id);
      const name = app.user.globalName || app.user.username;
      if (s["discord.autoRoleOnAccept"] && guildId) {
        const { acceptRoles, enqueueMemberChanges, removeRolesOnAccept } = await import("@/lib/discord/roles");
        const roles = acceptRoles(app.position, "");
        jobIds.push(
          ...(await enqueueMemberChanges(tx, {
            mode: "accept",
            guildId,
            discordUserId: app.user.discordId,
            roles,
            removeRoles: removeRolesOnAccept(app.position, roles),
            nickPrefix: null,
            fallbackName: name,
            applicationId: app.id,
            publicId: app.publicId,
            reason: `Bewerbung ${app.publicId ?? ""} – von der Warteliste nachgerückt`.trim(),
          })),
        );
      }
      const hook = await enqueueWhitelistWebhook(tx, whitelistEvent("whitelist.added", app, "waitlist", now), app.id);
      if (hook) jobIds.push(hook);
      const body = promotedText(name);
      const message = await tx.message.create({ data: { applicationId: app.id, direction: "SYSTEM", body, deliveryStatus: "PENDING" } });
      const dm = await enqueue(
        {
          type: "DM",
          discordUserId: app.user.discordId,
          purpose: "status",
          message: buildApplicantMessage({ title: "Du bist nachgerückt!", body, publicId: app.publicId, statusUrl: `${publicEnv.appUrl}/dashboard/${app.id}` }),
        },
        { tx, messageId: message.id, applicationId: app.id },
      );
      jobIds.push(dm.id);
      await tx.auditLog.create({ data: { action: "application.waitlist_promoted", targetType: "application", targetId: app.id, meta: { publicId: app.publicId } } });
      const log = await botLog(`⏫ **${app.publicId}** (${esc(name)}) ist von der Warteliste nachgerückt – jetzt auf der Whitelist`, {
        tx,
        applicationId: app.id,
        url: `${publicEnv.appUrl}/team/bewerbungen/${app.id}`,
      });
      if (log) jobIds.push(log);
    }
  });
  if (jobIds.length) await runOutbox({ ids: jobIds }).catch((e) => console.error("[waitlist]", e));
  return promoted.length;
}

/** Im Hintergrund nachrücken lassen (nach Statuswechsel, Grenze geändert), Fehler nur protokollieren. */
export function promoteFromWaitlistLater(db: PrismaClient) {
  return promoteFromWaitlist(db).catch((e) => console.error("[waitlist]", e));
}
