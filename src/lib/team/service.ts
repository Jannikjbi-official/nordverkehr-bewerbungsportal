import "server-only";
import { db } from "@/lib/db";
import { env, publicEnv } from "@/lib/env";
import { getSettings } from "@/lib/settings";
import { enqueue } from "@/lib/discord/outbox-db";
import { canTeamTransition } from "@/lib/applications/status";
import { kindOf } from "@/lib/kinds";
import { cooldownUntil, effectiveCooldownDays } from "@/lib/applications/rules";
import { buildApplicantMessage } from "@/lib/messages/embed";
import { PORTAL_ANSWER_LABEL, portalAnswerUrl } from "@/lib/discord/interactions";
import { buildTemplateVars, renderTemplate, type TemplateVars } from "@/lib/messages/placeholders";
import type { ApplicationStatus } from "@prisma/client";
import { UserFacingError } from "@/lib/applications/service";
import { botLog, esc } from "@/lib/discord/botlog";
import { postToThread } from "@/lib/discord/threads";
import { isRejectionCategory } from "@/lib/applications/rejection";
import { avatarUrl } from "@/lib/discord/snowflake";
import { STATUS_LABEL } from "@/lib/applications/status";
import { clearPastInterview, releaseFutureSlot } from "@/lib/team/slots";
import { enqueueWhitelistWebhook, isWhitelistKind, lockWhitelist, mustWait, promoteFromWaitlistLater, waitlistText, whitelistEvent, whitelistUsage } from "@/lib/whitelist/waitlist";

type Actor = { id: string; globalName: string | null; username: string; discordId: string; avatar: string | null; isAdmin: boolean };
const actorName = (a: { globalName: string | null; username: string }) => a.globalName || a.username;

const FINAL: ApplicationStatus[] = ["ACCEPTED", "REJECTED"];

/** Statuswechsel durch das Team (inkl. optionaler Rollenvergabe bei Annahme). */
export async function changeStatus(opts: {
  applicationId: string;
  to: ApplicationStatus;
  /** null = automatisch durch das Portal (dann `actorLabel` als Name) */
  actorId: string | null;
  actorLabel?: string;
  note?: string | null;
  reason?: string | null;
  /** Kategorie des Absagegrunds (nur bei „Abgelehnt“) */
  category?: string | null;
  /** Termin wurde gerade vom Team gesetzt – nicht als „alter Termin“ wegräumen */
  keepInterview?: boolean;
}) {
  const app = await db.application.findUnique({ where: { id: opts.applicationId }, include: { position: { include: { type: { select: { key: true } } } }, user: true } });
  if (!app) throw new UserFacingError("Bewerbung nicht gefunden.");
  if (app.status === opts.to) return { jobIds: [] as string[] };
  const kind = kindOf(app.position.type.key);
  if (opts.to === "INTERVIEW" && !kind.interview) throw new UserFacingError(`Bei der ${kind.noun} gibt es kein Gespräch – direkt annehmen oder absagen.`);
  if (!canTeamTransition(app.status, opts.to, { interview: kind.interview })) {
    throw new UserFacingError(`Wechsel von „${app.status}“ nach „${opts.to}“ ist nicht möglich.`);
  }
  // Vier-Augen-Prinzip (pro Stelle): Annahme erst ab X Pro-Stimmen bzw. nur durch Admins
  if (opts.to === "ACCEPTED") {
    if (!opts.actorId) throw new UserFacingError("Annehmen geht nur durch das Team.");
    const block = await acceptBlockReason(app.id, app.position, opts.actorId);
    if (block) throw new UserFacingError(block);
  }
  const settings = await getSettings();
  // Phase 2 (Bewerbungsgespräch) nur mit ausreichender Team-Bewertung
  if (opts.to === "INTERVIEW") {
    const block = await interviewBlockReason(app.id, settings["interview.minStars"]);
    if (block) throw new UserFacingError(block);
  }
  // Zwei (bzw. X) Prüfer: vor Gespräch und Annahme braucht es so viele eigene Bewertungen
  if (opts.to === "INTERVIEW" || opts.to === "ACCEPTED") {
    const block = await ratersBlockReason(app.id, settings["rating.requiredRaters"], opts.to);
    if (block) throw new UserFacingError(block);
  }
  const now = new Date();
  const jobIds: string[] = [];
  const whitelist = isWhitelistKind(kind.key);
  // Angenommen, aber Whitelist voll → Warteliste (Platz für die Nachricht)
  let waitPlace: number | null = null;
  const leavingAccepted = app.status === "ACCEPTED" && opts.to !== "ACCEPTED";
  const wasWaiting = app.status === "ACCEPTED" && !!app.waitlistedAt;

  await db.$transaction(async (tx) => {
    let waitlisted = false;
    if (opts.to === "ACCEPTED" && whitelist && !app.isTest && settings["whitelist.limit"] > 0) {
      await lockWhitelist(tx);
      const usage = await whitelistUsage(tx, settings["whitelist.limit"]);
      waitlisted = mustWait({ kind: kind.key, isTest: app.isTest, limit: usage.limit, occupied: usage.occupied });
      if (waitlisted) waitPlace = usage.waiting + 1;
    }
    await tx.application.update({
      where: { id: app.id },
      data: {
        status: opts.to,
        firstReviewedAt: app.firstReviewedAt ?? (app.status === "SUBMITTED" ? now : undefined),
        decidedAt: FINAL.includes(opts.to) ? now : null,
        decidedById: FINAL.includes(opts.to) ? opts.actorId : null,
        rejectionReason: opts.to === "REJECTED" ? (opts.reason ?? app.rejectionReason) : null,
        rejectionCategory: opts.to === "REJECTED" ? (isRejectionCategory(opts.category) ? opts.category : app.rejectionCategory) : null,
        // Warteliste: nur solange „Angenommen“; neue Annahme beginnt ohne Nachrück-Vermerk
        waitlistedAt: waitlisted ? now : null,
        waitlistPromotedAt: null,
        // Angenommen → Probezeit startet (Einarbeitung siehe lib/team/onboarding.ts) – nur im Team
        ...(opts.to === "ACCEPTED" && kind.teamFeatures && settings["onboarding.probationDays"] > 0
          ? { probationUntil: new Date(now.getTime() + settings["onboarding.probationDays"] * 86_400_000) }
          : {}),
      },
    });
    await tx.statusChange.create({
      data: { applicationId: app.id, from: app.status, to: opts.to, actorId: opts.actorId, note: opts.note ?? null },
    });
    // Nicht mehr im Gespräch → künftigen Selbstbucher-Termin wieder freigeben (inkl. interviewAt);
    // erneut im Gespräch → alten, vergangenen Termin vergessen, damit neu gebucht werden kann
    if (opts.to !== "INTERVIEW") await releaseFutureSlot(tx, app.id, now);
    else if (!opts.keepInterview) await clearPastInterview(tx, app.id, now);
    const actor = opts.actorId ? await tx.user.findUnique({ where: { id: opts.actorId }, select: { globalName: true, username: true } }) : null;
    const actorText = actor ? actorName(actor) : (opts.actorLabel ?? "Team");
    const logJob = await botLog(
      `🔁 **${app.publicId}** (${app.position.title}): ${STATUS_LABEL[app.status]} → **${STATUS_LABEL[opts.to]}** – von ${esc(actorText)}`,
      { tx, applicationId: app.id, url: `${publicEnv.appUrl}/team/bewerbungen/${app.id}` },
    );
    if (logJob) jobIds.push(logJob);
    // Abgeschlossen → letzter Hinweis im Discord-Thread, dann archivieren
    if (FINAL.includes(opts.to)) {
      const t = await postToThread(app, `${opts.to === "ACCEPTED" ? "✅" : "❌"} **${STATUS_LABEL[opts.to]}** – von ${esc(actorText)}. Thread wird archiviert.`, {
        tx,
        archive: true,
        kind: "final",
      });
      if (t) jobIds.push(t);
    }
    await tx.auditLog.create({
      data: {
        actorId: opts.actorId,
        action: "application.status",
        targetType: "application",
        targetId: app.id,
        meta: { from: app.status, to: opts.to, publicId: app.publicId },
      },
    });

    const e = env();
    // Annahme: Rollen (Stelle + weitere der Stelle + allgemeine Zusatzrollen) und Namens-Präfix;
    // Zurücknehmen: wieder entfernen. Auf der Warteliste gibt es (noch) keine Rollen.
    const accepting = opts.to === "ACCEPTED" && !waitlisted;
    const reverting = leavingAccepted && !wasWaiting && settings["discord.revertOnUnaccept"];
    if ((accepting || reverting) && settings["discord.autoRoleOnAccept"] && e.DISCORD_GUILD_ID) {
      const { acceptRoles, enqueueMemberChanges, removeRolesOnAccept } = await import("@/lib/discord/roles");
      // Allgemeine Zusatzrollen (z. B. „Team“) und Namens-Präfix nur für Team-Bewerbungen
      const roles = acceptRoles(app.position, kind.teamFeatures ? settings["discord.acceptExtraRoleIds"] : "");
      jobIds.push(
        ...(await enqueueMemberChanges(tx, {
          mode: accepting ? "accept" : "revert",
          guildId: e.DISCORD_GUILD_ID,
          discordUserId: app.user.discordId,
          roles,
          removeRoles: removeRolesOnAccept(app.position, roles),
          nickPrefix: kind.teamFeatures ? app.position.nickPrefix : null,
          fallbackName: app.user.globalName || app.user.username,
          applicationId: app.id,
          publicId: app.publicId,
        })),
      );
    }
    // Whitelist-Schnittstelle zum Spielserver (Webhook, falls eingerichtet)
    if (whitelist && !app.isTest && (accepting || (leavingAccepted && !wasWaiting))) {
      const hook = await enqueueWhitelistWebhook(
        tx,
        whitelistEvent(accepting ? "whitelist.added" : "whitelist.removed", app, accepting ? "accepted" : "revoked", now),
        app.id,
      );
      if (hook) jobIds.push(hook);
    }
    // Warteliste: Bewerber erfährt seinen Platz (Portal + DM)
    if (waitlisted && waitPlace) {
      const body = waitlistText(app.user.globalName || app.user.username, waitPlace);
      const message = await tx.message.create({ data: { applicationId: app.id, direction: "SYSTEM", body, deliveryStatus: "PENDING" } });
      const dm = await enqueue(
        {
          type: "DM",
          discordUserId: app.user.discordId,
          purpose: "status",
          message: buildApplicantMessage({ title: "Angenommen – du stehst auf der Warteliste", body, publicId: app.publicId, statusUrl: `${publicEnv.appUrl}/dashboard/${app.id}` }),
        },
        { tx, messageId: message.id, applicationId: app.id },
      );
      jobIds.push(dm.id);
      const log = await botLog(`⏳ **${app.publicId}** angenommen, Whitelist voll – Warteliste Platz ${waitPlace}`, { tx, applicationId: app.id, url: `${publicEnv.appUrl}/team/bewerbungen/${app.id}` });
      if (log) jobIds.push(log);
    }
    // Willkommensgruß im Teamchat (pingt nur die neue Person) – nur für neue Teammitglieder
    if (accepting && kind.teamFeatures && settings["discord.welcomeChannelId"] && !app.isTest) {
      const { welcomeText } = await import("@/lib/discord/roles");
      const { buildWelcomeMessage } = await import("@/lib/messages/embed");
      const job = await enqueue(
        {
          type: "CHANNEL_MESSAGE",
          kind: "summary",
          channelId: settings["discord.welcomeChannelId"],
          message: buildWelcomeMessage(
            welcomeText(settings["discord.welcomeMessage"], { discordId: app.user.discordId, name: app.user.globalName || app.user.username, position: app.position.title }),
            app.user.discordId,
            avatarUrl(app.user.discordId, app.user.avatar, 128),
          ),
        },
        { tx, applicationId: app.id },
      );
      jobIds.push(job.id);
    }
  });
  // Kontingent: Annahme belegt einen Platz, Zurücknehmen gibt ihn frei (nur wenn diese Annahme einen belegt hatte)
  if (!app.isTest && (opts.to === "ACCEPTED" || app.status === "ACCEPTED")) {
    const { takeSeat, returnSeat } = await import("@/lib/positions/schedule");
    await (opts.to === "ACCEPTED" ? takeSeat(db, app.id, app.positionId) : returnSeat(db, app.id, app.positionId)).catch((e) => console.error("[seats]", e));
  }
  // Whitelist-Platz frei geworden → Warteliste rückt nach
  if (whitelist && leavingAccepted && !wasWaiting && !app.isTest) await promoteFromWaitlistLater(db);
  // Termin-Abgleich (Discord-Event, Erinnerung an den Betreuer) – nur wenn ein Gespräch beteiligt ist
  if (app.status === "INTERVIEW" || opts.to === "INTERVIEW" || app.interviewAt || app.discordEventId || app.teamReminderJobId || app.applicantReminderJobId) {
    const { syncInterviewLater } = await import("@/lib/team/interview-sync");
    await syncInterviewLater(app.id);
  }
  return { jobIds };
}

/** Regeln der Stelle als Text (für Hinweise in der Bewerbung) – oder null. */
export function acceptRuleText(position: { minProVotes: number | null; requireAdminApproval: boolean }) {
  const parts: string[] = [];
  if (position.minProVotes) parts.push(`mindestens ${position.minProVotes} Pro-Stimme${position.minProVotes === 1 ? "" : "n"}`);
  if (position.requireAdminApproval) parts.push("Freigabe durch einen Admin");
  return parts.length ? `Annahme nur mit ${parts.join(" und ")}.` : null;
}

/** Warum die Annahme (noch) nicht geht – oder null. */
/**
 * Hürde für Phase 2: Team-Schnitt im Bewertungsbogen muss mindestens `minStars` sein.
 * Ohne Bewertung geht es auch nicht weiter. 0 = keine Hürde.
 */
export async function interviewBlockReason(applicationId: string, minStars: number) {
  if (!minStars) return null;
  const { summarizeRatings, formatScore, criteriaFor, withLegacy } = await import("@/lib/team/ratings");
  const [ratings, app] = await Promise.all([
    db.rating.findMany({ where: { applicationId }, select: { scores: true } }),
    db.application.findUnique({ where: { id: applicationId }, select: { position: { select: { ratingCriteria: true } } } }),
  ]);
  return interviewBlockText(summarizeRatings(ratings, withLegacy(criteriaFor(app?.position))).overall, minStars, formatScore);
}

/** Text für die Hürde (rein, für Tests und die Anzeige in der Detailansicht). */
export function interviewBlockText(overall: number | null, minStars: number, format: (n: number | null) => string = String) {
  if (!minStars) return null;
  if (overall === null) return `Phase 2 (Gespräch) erst nach der Bewertung: Bitte zuerst im Bewertungsbogen Sterne vergeben (mindestens ${format(minStars)} im Schnitt).`;
  if (overall < minStars) return `Unter ${format(minStars)} Sternen geht es nicht ins Gespräch (Team-Schnitt ${format(overall)}). Bewertung prüfen oder absagen.`;
  return null;
}

/** Hat dieser Bogen mindestens einen Punkt? */
export const hasScores = (scores: unknown) => !!scores && typeof scores === "object" && Object.values(scores as Record<string, unknown>).some((v) => typeof v === "number");

/**
 * Zwei Prüfer pro Bewerbung: vor Gespräch und Annahme müssen mindestens `required`
 * Teammitglieder eigene Punkte vergeben haben. 0 oder 1 = keine Hürde.
 */
export async function ratersBlockReason(applicationId: string, required: number, to: "INTERVIEW" | "ACCEPTED" = "INTERVIEW") {
  if (required <= 1) return null;
  const ratings = await db.rating.findMany({ where: { applicationId }, select: { scores: true } });
  return ratersBlockText(ratings.filter((r) => hasScores(r.scores)).length, required, to);
}

/** Text für die Prüfer-Hürde (rein, für Tests und die Detailansicht). */
export function ratersBlockText(raters: number, required: number, to: "INTERVIEW" | "ACCEPTED" = "INTERVIEW") {
  if (required <= 1 || raters >= required) return null;
  const step = to === "ACCEPTED" ? "Annahme" : "Gespräch";
  const so = raters === 0 ? "hat noch niemand" : raters === 1 ? "hat 1 Teammitglied" : `haben ${raters} Teammitglieder`;
  return `${step} erst nach ${required} Prüfern: Bisher ${so} den Bewertungsbogen ausgefüllt. Bitte eine Zweitmeinung anfragen.`;
}

export async function acceptBlockReason(applicationId: string, position: { minProVotes: number | null; requireAdminApproval: boolean }, actorId: string) {
  if (position.requireAdminApproval) {
    const actor = await db.user.findUnique({ where: { id: actorId }, select: { isAdmin: true } });
    if (!actor?.isAdmin) return "Vier-Augen-Prinzip: Bei dieser Stelle darf nur ein Admin annehmen.";
  }
  if (position.minProVotes) {
    const pro = await db.vote.count({ where: { applicationId, value: "PRO" } });
    if (pro < position.minProVotes) return `Vier-Augen-Prinzip: Für die Annahme braucht es mindestens ${position.minProVotes} Pro-Stimmen (bisher ${pro}).`;
  }
  return null;
}

/**
 * Bewerbung claimen (betreuen), freigeben oder übernehmen.
 * Freigeben dürfen der Claimer selbst und Admins; übernehmen darf jedes Teammitglied.
 */
export async function setClaim(opts: { applicationId: string; actor: Actor; action: "claim" | "release" }) {
  const app = await db.application.findUnique({
    where: { id: opts.applicationId },
    include: { position: { select: { title: true } }, claimedBy: { select: { id: true, globalName: true, username: true } } },
  });
  if (!app || app.status === "DRAFT") throw new UserFacingError("Bewerbung nicht gefunden.");
  const jobIds: string[] = [];

  if (opts.action === "release") {
    if (!app.claimedById) return { jobIds };
    if (app.claimedById !== opts.actor.id && !opts.actor.isAdmin) throw new UserFacingError("Nur wer die Bewerbung geclaimt hat (oder ein Admin) kann sie freigeben.");
    await db.application.update({ where: { id: app.id }, data: { claimedById: null, claimedAt: null } });
    const j = await botLog(`🔓 ${esc(actorName(opts.actor))} hat **${app.publicId}** freigegeben`, { applicationId: app.id });
    if (j) jobIds.push(j);
  } else {
    if (app.claimedById === opts.actor.id) return { jobIds };
    // Bedingtes Update: niemand claimt versehentlich über einen gleichzeitigen Claim hinweg
    const res = await db.application.updateMany({
      where: app.claimedById
        ? { id: app.id, claimedById: app.claimedById }
        : { id: app.id, OR: [{ claimedById: null }] },
      data: { claimedById: opts.actor.id, claimedAt: new Date() },
    });
    if (res.count === 0) throw new UserFacingError("Gerade hat jemand anderes geclaimt. Lade die Seite neu.");
    // Wer claimt, liest: „Eingereicht“ → „In Prüfung“ (bedingt, falls parallel schon geändert)
    let toReview = false;
    if (app.status === "SUBMITTED") {
      const now = new Date();
      toReview =
        (
          await db.application.updateMany({
            where: { id: app.id, status: "SUBMITTED" },
            data: { status: "IN_REVIEW", firstReviewedAt: app.firstReviewedAt ?? now },
          })
        ).count === 1;
      if (toReview) {
        await db.statusChange.create({ data: { applicationId: app.id, from: "SUBMITTED", to: "IN_REVIEW", actorId: opts.actor.id, note: "Beim Claimen" } });
        await db.auditLog.create({
          data: { actorId: opts.actor.id, action: "application.status", targetType: "application", targetId: app.id, meta: { from: "SUBMITTED", to: "IN_REVIEW", publicId: app.publicId, viaClaim: true } },
        });
      }
    }
    const from = app.claimedBy ? ` (übernommen von ${esc(actorName(app.claimedBy))})` : "";
    const j = await botLog(`📌 ${esc(actorName(opts.actor))} betreut jetzt **${app.publicId}** (${app.position.title})${from}${toReview ? " – Status: **In Prüfung**" : ""}`, { applicationId: app.id });
    if (j) jobIds.push(j);
    // Bewerber erfährt, wer ihn jetzt betreut (Portal + DM)
    const { notifyApplicantClaimed } = await import("@/lib/team/claim-notice");
    const n = await notifyApplicantClaimed(app.id, opts.actor, { takeover: !!app.claimedBy }).catch((e) => (console.error("[claim-notice]", e), null));
    if (n) jobIds.push(n);
  }
  await db.auditLog.create({
    data: { actorId: opts.actor.id, action: `application.${opts.action}`, targetType: "application", targetId: app.id, meta: { publicId: app.publicId } },
  });
  // Neuer Betreuer → Erinnerung vor dem Gespräch geht an ihn (nur bei Gespräch mit Termin)
  if (app.status === "INTERVIEW" && (app.interviewAt || app.teamReminderJobId || app.applicantReminderJobId)) {
    const { syncInterviewLater } = await import("@/lib/team/interview-sync");
    await syncInterviewLater(app.id);
  }
  return { jobIds };
}

/** Platzhalter-Werte für eine Bewerbung (für Vorschau und Versand). */
export async function getTemplateVarsFor(applicationId: string, teamMember: { globalName: string | null; username: string }) {
  const app = await db.application.findUnique({ where: { id: applicationId }, include: { position: true, user: true } });
  if (!app) return null;
  const settings = await getSettings();
  const cooldownDays = effectiveCooldownDays(app.position, { cooldownDays: settings["applications.cooldownDays"], minAge: 0 });
  const decided = app.decidedAt ?? new Date();
  return buildTemplateVars({
    applicant: app.user,
    positionTitle: app.position.title,
    publicId: app.publicId,
    submittedAt: app.submittedAt,
    interviewAt: app.interviewAt,
    teamMemberName: teamMember.globalName || teamMember.username,
    cooldownUntil: cooldownUntil(decided, cooldownDays),
    cooldownDays,
    processingTime: settings["applications.processingTime"],
    dashboardUrl: `${publicEnv.appUrl}/dashboard/${app.id}`,
    discordInvite: publicEnv.discordInvite,
  });
}

/** Nachricht an Bewerber: im Portal speichern + als Discord-DM zustellen. */
export async function sendTeamMessage(opts: {
  applicationId: string;
  actor: Actor;
  /** Als "Nordverkehr-Team" statt mit eigenem Namen senden */
  asTeam?: boolean;
  title: string;
  body: string;
  templateIds: string[];
  vars?: Partial<TemplateVars>;
  /** Rückfrage mit Frist: Antwort erwartet (Erinnerung/Vorschlag „schließen“ mit den Tagesaufgaben) */
  expectReply?: boolean;
}) {
  const app = await db.application.findUnique({ where: { id: opts.applicationId }, include: { user: true } });
  if (!app || app.status === "DRAFT") throw new UserFacingError("Bewerbung nicht gefunden.");
  const asTeam = !!opts.asTeam;
  const baseVars = await getTemplateVarsFor(app.id, asTeam ? { globalName: "das Nordverkehr-Team", username: "team" } : opts.actor);
  const rendered = renderTemplate(opts.body, { ...baseVars, ...opts.vars });
  const title = renderTemplate(opts.title || "Nachricht vom Nordverkehr-Team", { ...baseVars, ...opts.vars }).text.slice(0, 200);
  if (rendered.text.trim().length < 2) throw new UserFacingError("Die Nachricht ist leer.");

  return db.$transaction(async (tx) => {
    const message = await tx.message.create({
      data: {
        applicationId: app.id,
        direction: "TEAM_TO_APPLICANT",
        authorId: opts.actor.id,
        asTeam,
        body: rendered.text,
        templateIds: opts.templateIds,
        deliveryStatus: "PENDING",
      },
    });
    if (opts.expectReply) {
      await tx.application.update({ where: { id: app.id }, data: { awaitingReplySince: new Date(), awaitingRemindedAt: null } });
    }
    const job = await enqueue(
      {
        type: "DM",
        discordUserId: app.user.discordId,
        purpose: "team_message",
        message: buildApplicantMessage({
          title,
          body: rendered.text,
          publicId: app.publicId,
          statusUrl: portalAnswerUrl(publicEnv.appUrl, app.id),
          buttonLabel: PORTAL_ANSWER_LABEL,
          author: asTeam ? null : { name: actorName(opts.actor), iconUrl: avatarUrl(opts.actor.discordId, opts.actor.avatar, 128) },
        }),
      },
      { tx, messageId: message.id, applicationId: app.id },
    );
    const logJob = await botLog(
      `✉️ ${esc(actorName(opts.actor))} hat **${app.publicId}** geschrieben${asTeam ? " (als Team)" : ""}`,
      { tx, applicationId: app.id, url: `${publicEnv.appUrl}/team/bewerbungen/${app.id}` },
    );
    await tx.auditLog.create({
      data: {
        actorId: opts.actor.id,
        action: "application.message",
        targetType: "application",
        targetId: app.id,
        meta: { messageId: message.id, templates: opts.templateIds.length },
      },
    });
    return { messageId: message.id, jobIds: [job.id, ...(logJob ? [logJob] : [])], missing: rendered.missing };
  });
}

/**
 * Rückzug während der Bearbeitung bestätigen: Bewerbung verschwindet aus dem
 * Dashboard, Rückfragen sind beendet, der Bewerber bekommt eine kurze
 * Bestätigung (Portal + DM) und das Bot-Log einen Eintrag.
 */
export async function acknowledgeWithdrawal(opts: { applicationId: string; actor: Actor }) {
  const app = await db.application.findUnique({ where: { id: opts.applicationId }, include: { user: true, position: { select: { title: true } } } });
  if (!app || app.status !== "WITHDRAWN") throw new UserFacingError("Diese Bewerbung ist nicht zurückgezogen.");
  if (app.withdrawAckAt) return { jobIds: [] as string[] };

  const name = app.user.globalName || app.user.username;
  const body =
    `Moin ${name},\n\nwir haben deinen Rückzug der Bewerbung als **${app.position.title}** (${app.publicId}) gesehen und bestätigt. ` +
    `Danke, dass du Bescheid gegeben hast – du kannst dich später jederzeit gern wieder bewerben.`;

  return db.$transaction(async (tx) => {
    // Bedingt setzen: zwei gleichzeitige Klicks erzeugen nur eine Bestätigung
    const res = await tx.application.updateMany({
      where: { id: app.id, OR: [{ withdrawAckAt: null }] },
      data: { withdrawAckAt: new Date(), withdrawAckById: opts.actor.id },
    });
    if (res.count === 0) return { jobIds: [] as string[] };

    const message = await tx.message.create({
      data: { applicationId: app.id, direction: "SYSTEM", body, deliveryStatus: "PENDING" },
    });
    const dm = await enqueue(
      {
        type: "DM",
        discordUserId: app.user.discordId,
        purpose: "status",
        message: buildApplicantMessage({ title: "Rückzug bestätigt", body, publicId: app.publicId, statusUrl: `${publicEnv.appUrl}/dashboard/${app.id}` }),
      },
      { tx, messageId: message.id, applicationId: app.id },
    );
    const log = await botLog(`✅ ${esc(actorName(opts.actor))} hat den Rückzug von **${app.publicId}** (${app.position.title}) bestätigt`, {
      tx,
      applicationId: app.id,
      url: `${publicEnv.appUrl}/team/bewerbungen/${app.id}`,
    });
    await tx.auditLog.create({
      data: { actorId: opts.actor.id, action: "application.withdraw_ack", targetType: "application", targetId: app.id, meta: { publicId: app.publicId } },
    });
    return { jobIds: [dm.id, ...(log ? [log] : [])] };
  });
}
