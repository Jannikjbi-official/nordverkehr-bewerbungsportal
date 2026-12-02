/**
 * Gesprächstermin abgleichen – nach jeder Änderung an Termin, Status oder Betreuer:
 *  - Discord-Server-Event („Bewerbungsgespräch · Support (NV-…)“) anlegen, verschieben
 *    oder löschen (Einstellung interview.discordEvent; Bot braucht „Events verwalten“).
 *    Ohne Bewerbernamen – Events sieht der ganze Server.
 *  - Erinnerungs-DM an das Team X Minuten vorher planen (Outbox mit runAt) bzw.
 *    die alte Planung verwerfen: an den Betreuer, ohne Betreuer an die Person, die den
 *    gebuchten Termin angelegt hat. Pünktlich zugestellt wird sie vom Worker; ohne Worker
 *    beim nächsten Besuch im Team-Bereich.
 *  - Ebenso eine kurze Erinnerung an den Bewerber Y Minuten vorher (mit „Ich kann nicht“).
 * Fehler bei Discord werden nur protokolliert – der Termin selbst steht im Portal.
 */
import { db } from "@/lib/db";
import { enqueue } from "@/lib/discord/outbox-db";
import { publicEnv } from "@/lib/env";
import { buildApplicantMessage, discordTime } from "@/lib/messages/embed";
import { getSettings } from "@/lib/settings";
import { cancelCustomId } from "@/lib/discord/interactions";

const MIN = 60_000;

export async function syncInterview(applicationId: string, now = new Date()) {
  const app = await db.application.findUnique({
    where: { id: applicationId },
    include: {
      position: { select: { title: true } },
      user: { select: { discordId: true, globalName: true, username: true } },
      slot: { select: { durationMin: true, createdBy: { select: { id: true, discordId: true, globalName: true, username: true } } } },
      claimedBy: { select: { id: true, discordId: true, globalName: true, username: true } },
    },
  });
  if (!app) return;
  const s = await getSettings();
  const active = app.status === "INTERVIEW" && !!app.interviewAt && app.interviewAt.getTime() > now.getTime();
  const start = app.interviewAt;
  const end = start ? new Date(start.getTime() + (app.slot?.durationMin ?? 30) * MIN) : null;

  // ── Discord-Event
  const guildId = process.env.DISCORD_GUILD_ID;
  if (guildId && (app.discordEventId || (active && s["interview.discordEvent"]))) {
    try {
      const { getDiscordApi } = await import("@/lib/discord/client");
      const api = getDiscordApi();
      const event = {
        name: `Bewerbungsgespräch · ${app.position.title}`,
        description: `Bewerbung ${app.publicId ?? ""} – Details im Team-Bereich: ${publicEnv.appUrl}/team/bewerbungen/${app.id}`,
        location: "Discord – Sprachkanal Bewerbungsgespräche",
        channelId: s["interview.voiceChannelId"] || null,
        start: start!,
        end: end!,
      };
      if (active && s["interview.discordEvent"]) {
        if (app.discordEventId && api.updateEvent) await api.updateEvent(guildId, app.discordEventId, event);
        else if (api.createEvent) {
          const id = await api.createEvent(guildId, event);
          await db.application.update({ where: { id: app.id }, data: { discordEventId: id } });
        }
      } else if (app.discordEventId) {
        if (api.deleteEvent) await api.deleteEvent(guildId, app.discordEventId);
        await db.application.update({ where: { id: app.id }, data: { discordEventId: null } });
      }
    } catch (e) {
      console.error("[interview-event]", e);
    }
  }

  // ── Erinnerungen: alte Planung verwerfen, ggf. neu planen
  const old = [app.teamReminderJobId, app.applicantReminderJobId].filter((x): x is string => !!x);
  if (old.length) await db.outboxJob.deleteMany({ where: { id: { in: old }, status: "PENDING" } });

  // Team: Betreuer – ohne Betreuer, wer den gebuchten Termin angelegt hat
  let jobId: string | null = null;
  const minutes = s["interview.teamReminderMinutes"];
  const host = app.claimedBy ?? app.slot?.createdBy ?? null;
  if (active && minutes > 0 && host && start) {
    const runAt = new Date(Math.max(now.getTime(), start.getTime() - minutes * MIN));
    const job = await enqueue(
      {
        type: "DM",
        discordUserId: host.discordId,
        purpose: "team_reminder",
        message: buildApplicantMessage({
          title: `Gleich: Gespräch ${app.publicId ?? ""}`,
          body: `Moin ${host.globalName || host.username}, um **${discordTime(start, "t")} Uhr** (${discordTime(start, "R")}) ist das Gespräch für **${app.position.title}** (${app.publicId}).${app.claimedBy ? "" : " Die Bewerbung hat noch keinen Betreuer – du hast den Termin angelegt."} Protokoll und Fragen findest du in der Bewerbung.`,
          statusUrl: `${publicEnv.appUrl}/team/bewerbungen/${app.id}`,
          buttonLabel: "Zur Bewerbung",
        }),
      },
      { applicationId: app.id, runAt },
    );
    jobId = job.id;
  }

  // Bewerber: kurz vorher (nur wenn der Zeitpunkt noch vor dem Gespräch liegt)
  let applicantJobId: string | null = null;
  const aMinutes = s["interview.applicantReminderMinutes"];
  if (active && aMinutes > 0 && start && !app.isTest) {
    const runAt = new Date(Math.max(now.getTime(), start.getTime() - aMinutes * MIN));
    const job = await enqueue(
      {
        type: "DM",
        discordUserId: app.user.discordId,
        purpose: "reminder",
        // Gesprächserinnerung geht immer sofort raus (auch in der Nachtruhe)
        ignoreNight: true,
        message: buildApplicantMessage({
          title: "Gleich ist dein Gespräch",
          body: applicantReminderText(app.user.globalName || app.user.username, app.position.title, start),
          publicId: app.publicId,
          statusUrl: `${publicEnv.appUrl}/dashboard/${app.id}`,
          action: { label: "Ich kann nicht", customId: cancelCustomId(app.id, start), emoji: "🚫" },
        }),
      },
      { applicationId: app.id, runAt },
    );
    applicantJobId = job.id;
  }
  if (jobId !== app.teamReminderJobId || applicantJobId !== app.applicantReminderJobId) {
    await db.application.update({ where: { id: app.id }, data: { teamReminderJobId: jobId, applicantReminderJobId: applicantJobId } });
  }
}

/** Text der kurzen Erinnerung an den Bewerber (rein, für Tests). */
export function applicantReminderText(name: string, position: string, start: Date) {
  return `Moin ${name}, gleich geht's los: Dein Gespräch für **${position}** ist um **${discordTime(start, "t")} Uhr** (${discordTime(start, "R")}) auf unserem Discord im Sprachkanal.\n\nKurz vorbereiten: ${publicEnv.appUrl}/gespraech\n\nKlappt es doch nicht? Sag unten mit „Ich kann nicht“ ab.`;
}

/** Im Hintergrund abgleichen (nach der Antwort), Fehler nur protokollieren. */
export function syncInterviewLater(applicationId: string) {
  return syncInterview(applicationId).catch((e) => console.error("[interview-sync]", e));
}
