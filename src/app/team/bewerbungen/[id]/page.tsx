import { kindOf } from "@/lib/kinds";
import type { Metadata } from "next";
import { LiveRefresh } from "@/components/LiveRefresh";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ArrowLeft, ArrowSquareOut, CalendarCheck, Columns, DiscordLogo, Printer, WarningCircle, Flask } from "@phosphor-icons/react/ssr";
import { Avatar, DeliveryBadge, Notice, StatusBadge, cn, formatDay, formatDayTime, formatRelative } from "@/components/ui";
import { DiscordMarkdown } from "@/components/DiscordMarkdown";
import { ChatAvatar, ChatRoleBadge, personName } from "@/components/ChatParticipant";
import {
  CommentBox,
  FollowUp,
  ImprovementTip,
  ReviewChecklist,
  SecondOpinion,
  DeleteCommentButton,
  InterviewForm,
  RetryDeliveryButton,
  StatusControl,
  VotePanel,
} from "@/components/team/DetailControls";
import { MessageComposer } from "@/components/team/MessageComposer";
import { ClaimBox } from "@/components/team/ClaimBox";
import { HelpLink } from "@/components/team/HelpLink";
import { DmNoticeButton } from "@/components/team/DmNoticeButton";
import { DM_DEADLINE_KINDS } from "@/lib/applications/dm-deadline";
import { AckWithdrawalButton } from "@/components/team/AckWithdrawalButton";
import { avatarUrl } from "@/lib/discord/snowflake";
import { AiPanel } from "@/components/team/AiPanel";
import { Tabs } from "@/components/Tabs";
import { QuizPill } from "@/components/team/QuizPill";
import { NoShowButton } from "@/components/team/NoShowButton";
import { noShowSuspected, voiceSummary } from "@/lib/team/voice";
import { isJunior } from "@/lib/team/rights";
import { lastBeat } from "@/lib/team/alerts";
import { InterviewProtocol } from "@/components/team/InterviewProtocol";
import { buildProtocol, protocolQuestions, suggestFollowUps } from "@/lib/team/interview";
import { testScenarioLabel } from "@/lib/setup/test-applications";
import { isHeldNow } from "@/lib/night";
import { canSeePosition, viewerOf } from "@/lib/team/visibility";
import { RatingPanel } from "@/components/team/RatingPanel";
import { OnboardingPanel } from "@/components/team/OnboardingPanel";
import { MuteControl } from "@/components/team/MuteControl";
import { ProbationPanel } from "@/components/team/ProbationPanel";
import { MENTOR_FEEDBACK_DAYS, readMentorFeedback } from "@/lib/team/probation";
import { onboardingItems, readOnboarding } from "@/lib/team/onboarding";
import { cleanScores, criteriaFor, formatScore, summarizeRatings, withLegacy } from "@/lib/team/ratings";
import { claimAndScore, isScoringPending, readAiRating, scoringBlockedReason } from "@/lib/ai/scoring";
import { after } from "next/server";
import { applyGuildState, guildStateKnown } from "@/lib/applications/guild-watch";
import { aiScoreAllowed } from "@/lib/applications/form";
import type { AiRatingView } from "@/components/team/RatingPanel";
import { TagPills } from "@/components/team/TagPills";
import { RetagButton } from "@/components/team/RetagButton";
import { requireTeam, getAccess } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getBotProfile } from "@/lib/discord/bot-profile";
import { getSettings } from "@/lib/settings";
import { acceptRuleText, getTemplateVarsFor, interviewBlockText, ratersBlockText } from "@/lib/team/service";
import { waitlistPosition } from "@/lib/whitelist/waitlist";
import { FOLLOW_UP_DAYS, STATUS_LABEL, SUGGESTED_CATEGORIES, allowedTeamTargets, canFollowUp } from "@/lib/applications/status";
import { formatAnswerForDisplay, type AnswerValue } from "@/lib/applications/form";
import { nameFlag, type ApplicationFlag } from "@/lib/applications/flags";
import type { ApplicationStatus } from "@prisma/client";
import { isAiConfigured } from "@/lib/ai/config";
import { nowMs } from "@/lib/time";
import { todayBerlin } from "@/lib/changelog";
import { checklistFor } from "@/lib/team/review-checklist";

export const metadata: Metadata = { title: "Bewerbung" };

export default function TeamApplicationPage(props: PageProps<"/team/bewerbungen/[id]">) {
  return (
    <Suspense fallback={<div className="nv-skeleton h-[48rem]" />}>
      <Detail {...props} />
    </Suspense>
  );
}

async function Detail({ params, searchParams }: PageProps<"/team/bewerbungen/[id]">) {
  const { user: me, access } = await requireTeam();
  const { id } = await params;
  const sp = await searchParams;
  if (!/^[a-z0-9]{10,40}$/i.test(id)) notFound();

  const app = await db.application.findUnique({
    where: { id },
    include: {
      user: true,
      position: { include: { type: { select: { key: true } } } },
      claimedBy: { select: { id: true, globalName: true, username: true, discordId: true, avatar: true } },
      answers: { orderBy: { sortOrder: "asc" } },
      votes: { include: { user: { select: { globalName: true, username: true } } }, orderBy: { createdAt: "asc" } },
      slot: { select: { id: true } },
      feedback: true,
      ratings: { include: { user: { select: { globalName: true, username: true } } }, orderBy: { createdAt: "asc" } },
      reviewRequests: { where: { doneAt: null }, include: { user: { select: { globalName: true, username: true } } }, orderBy: { createdAt: "asc" } },
      comments: { include: { author: { select: { globalName: true, username: true, discordId: true, avatar: true } } }, orderBy: { createdAt: "asc" } },
      messages: { include: { author: { select: { globalName: true, username: true, discordId: true, avatar: true, isAdmin: true, isTeam: true } } }, orderBy: { createdAt: "asc" } },
      statusChanges: { include: { actor: { select: { globalName: true, username: true } } }, orderBy: { createdAt: "asc" } },
      interviewNotes: { include: { author: { select: { globalName: true, username: true } } }, orderBy: { createdAt: "asc" } },
      interviewChecks: { include: { checkedBy: { select: { globalName: true, username: true } } } },
    },
  });
  if (!app || app.status === "DRAFT") notFound();
  // Zuständigkeit pro Stelle
  if (!canSeePosition(viewerOf(me, access), app.position)) notFound();
  const ackBy = app.withdrawAckById ? await db.user.findUnique({ where: { id: app.withdrawAckById }, select: { globalName: true, username: true } }) : null;

  const [settings, templates, vars, otherApps, activeBan, applicantAccess, bot] = await Promise.all([
    getSettings(),
    // Nur Bausteine für alle Arten oder genau diese Bewerbungsart (Team/Whitelist/Beta)
    db.messageTemplate.findMany({
      where: { active: true, OR: [{ kinds: { isEmpty: true } }, { kinds: { has: kindOf(app.position.type.key).key } }] },
      orderBy: [{ category: "asc" }, { sortOrder: "asc" }],
    }),
    getTemplateVarsFor(app.id, me),
    db.application.findMany({
      where: { userId: app.userId, NOT: { id: app.id }, status: { not: "DRAFT" } },
      select: { id: true, publicId: true, status: true, position: { select: { title: true } } },
      orderBy: { submittedAt: "desc" },
    }),
    db.userBan.findFirst({ where: { subjectId: app.userId, liftedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } }),
    // Discord-Profil aktuell halten (kurzer Cache, Beitrittsdatum vom Server)
    getAccess(app.user).catch(() => null),
    getBotProfile(),
  ]);

  const openMessages = typeof sp.status === "string" || app.messages.some((m) => m.direction === "APPLICANT_TO_TEAM" && !m.readAt);
  // Neue Antworten des Bewerbers als gelesen markieren (Team-Sicht)
  if (app.messages.some((m) => m.direction === "APPLICANT_TO_TEAM" && !m.readAt)) {
    await db.message.updateMany({ where: { applicationId: app.id, direction: "APPLICANT_TO_TEAM", readAt: null }, data: { readAt: new Date() } });
  }

  const statusHint = typeof sp.status === "string" ? (sp.status as ApplicationStatus) : app.status;
  const suggested = SUGGESTED_CATEGORIES[statusHint] ?? SUGGESTED_CATEGORIES[app.status] ?? [];
  // Gespeicherte Hinweise + Namens-Check mit dem aktuellen Namen (Name kann sich nach dem Absenden ändern)
  const storedFlags = app.flags as unknown as ApplicationFlag[];
  const liveName = nameFlag([app.user.globalName, app.user.username]);
  const flags = liveName && !storedFlags.some((f) => f.message === liveName.message) ? [...storedFlags.filter((f) => f.code !== "inappropriate_name"), liveName] : storedFlags;
  const dmIssue = app.confirmationDmStatus === "DM_CLOSED" || app.confirmationDmStatus === "FAILED";
  // Bewerber nicht (mehr) auf dem Discord? (nur bei sicherer Antwort von Discord)
  const leftGuild = guildStateKnown(applicantAccess) && !applicantAccess!.inGuild && ["SUBMITTED", "IN_REVIEW", "INTERVIEW"].includes(app.status);
  // Austritt/Rückkehr erkannt → automatische Bot-Nachricht bzw. zurücksetzen (nach der Antwort)
  if (guildStateKnown(applicantAccess) && (leftGuild ? !app.guildLeftNotifiedAt : !!app.guildLeftNotifiedAt)) {
    const inGuildNow = applicantAccess!.inGuild;
    after(() => applyGuildState(app.id, inGuildNow).catch((e) => console.error("[guild-watch]", e)));
  }
  const accountAgeDays = Math.floor((nowMs() - app.user.discordCreatedAt.getTime()) / 86_400_000);
  const replyOverdue = !!app.awaitingReplySince && nowMs() - app.awaitingReplySince.getTime() >= settings["followup.closeDays"] * 86_400_000;
  const interviewPast = !!app.interviewAt && app.interviewAt.getTime() < nowMs();
  const junior = isJunior(me.roleIds, !!access?.isAdmin, settings["team.juniorRoleIds"]);
  // Sprachkanal-Erkennung (Worker): Anwesenheit im Gesprächskanal, Hinweis „Nicht erschienen?“
  const voiceInfo = voiceSummary(app.voiceJoinedAt, app.voiceLeftAt, app.interviewAt);
  // Erfasst wird nur mit laufendem Worker (Herzschlag alle 5 Min.) – sonst kein „Nicht erschienen?“-Verdacht
  const workerBeat = app.status === "INTERVIEW" && settings["interview.voiceChannelId"] ? await lastBeat(db, "worker") : null;
  const voiceTracking = !!workerBeat && nowMs() - workerBeat.getTime() < 15 * 60_000;
  const suspectNoShow = app.status === "INTERVIEW" && noShowSuspected({ interviewAt: app.interviewAt, voiceJoinedAt: app.voiceJoinedAt, now: nowMs(), tracking: voiceTracking });
  const myVote = app.votes.find((v) => v.userId === me.id)?.value ?? null;
  const aiEnabled = settings["ai.enabled"] && isAiConfigured();
  const myRating = app.ratings.find((r) => r.userId === me.id);
  const criteria = criteriaFor(app.position);
  // Zweitmeinung: Wer gefragt wurde, sieht die anderen Bewertungen erst nach der eigenen
  const blindRating = app.reviewRequests.some((r) => r.userId === me.id) && !Object.keys(cleanScores(myRating?.scores, criteria)).length;
  // Schnitt inkl. Bewertungen von vor einem Wechsel auf eigene Kriterien (Panel zeigt nur die aktuellen Kriterien)
  const ratingSummary = summarizeRatings(app.ratings, withLegacy(criteria));
  // Phase 2 (Gespräch) erst ab X Sternen Team-Schnitt
  const interviewBlock = kindOf(app.position.type.key).interview && ["SUBMITTED", "IN_REVIEW"].includes(app.status) ? interviewBlockText(ratingSummary.overall, settings["interview.minStars"], formatScore) : null;
  const kind = kindOf(app.position.type.key);
  // Hinweis „DMs öffnen“ mit Frist (lib/applications/dm-deadline.ts) – nur wenn DMs nicht ankommen
  const dmPanel =
    DM_DEADLINE_KINDS.includes(kind.key) &&
    !app.isTest &&
    ["SUBMITTED", "IN_REVIEW", "INTERVIEW"].includes(app.status) &&
    (dmIssue || !!app.dmDeadlineAt || !!app.dmNoticeManualAt || app.messages.some((m) => m.deliveryStatus === "DM_CLOSED"));
  // Zwei Prüfer: Gespräch und Annahme erst, wenn genug Teammitglieder bewertet haben
  const openForRating = ["SUBMITTED", "IN_REVIEW", "INTERVIEW"].includes(app.status);
  const ratersInterviewBlock = kind.interview && ["SUBMITTED", "IN_REVIEW"].includes(app.status) ? ratersBlockText(ratingSummary.raters, settings["rating.requiredRaters"], "INTERVIEW") : null;
  const ratersAcceptBlock = openForRating ? ratersBlockText(ratingSummary.raters, settings["rating.requiredRaters"], "ACCEPTED") : null;
  const statusTargets = allowedTeamTargets(app.status, { interview: kind.interview }).filter(
    (s) => !(s === "INTERVIEW" && (interviewBlock || ratersInterviewBlock)) && !(s === "ACCEPTED" && ratersAcceptBlock),
  );
  // Warteliste (Whitelist voll)
  const waitPlace = await waitlistPosition(db, app);
  // Noch keine KI-Punkte? Dann jetzt im Hintergrund nachholen (einmal, gesperrt gegen Doppelaufrufe)
  const wantsAutoScore = aiEnabled && settings["ai.autoScoreEnabled"] && app.status !== "WITHDRAWN" && !readAiRating(app.aiRating) && aiScoreAllowed(app);
  // Budget aufgebraucht o. Ä.? Dann nicht „bewertet gerade …“ anzeigen, sondern den Grund
  const scoreBlocked = wantsAutoScore ? await scoringBlockedReason(settings) : null;
  if (wantsAutoScore && !scoreBlocked && !isScoringPending(app)) {
    after(async () => {
      await claimAndScore(app.id);
    });
  }
  const storedAi = readAiRating(app.aiRating);
  const aiView: AiRatingView = !aiEnabled
    ? { kind: "off" }
    : !aiScoreAllowed(app)
      ? {
          kind: "notAllowed",
          consent: app.aiConsentRequestedAt
            ? {
                requestedAt: app.aiConsentRequestedAt.toISOString(),
                answer: app.aiConsentAnswer === "granted" || app.aiConsentAnswer === "denied" ? app.aiConsentAnswer : null,
                answeredAt: app.aiConsentAnsweredAt?.toISOString() ?? null,
              }
            : null,
        }
      : !storedAi
        ? scoreBlocked
          ? { kind: "unavailable", reason: scoreBlocked }
          : isScoringPending(app)
          ? { kind: "pending" }
          : settings["ai.autoScoreEnabled"] && app.status !== "WITHDRAWN"
            ? { kind: "pending" }
            : { kind: "none" }
        : "blocked" in storedAi
          ? { kind: "blocked", reason: storedAi.blocked, at: app.aiRatedAt?.toISOString() ?? "" }
          : { kind: "scores", scores: cleanScores(storedAi.scores), reasons: storedAi.reasons ?? {}, fazit: storedAi.fazit ?? null, at: app.aiRatedAt?.toISOString() ?? "" };

  const protocol = buildProtocol(
    protocolQuestions(app.position.interviewQuestions, settings["interview.defaultQuestions"], app.interviewExtraQuestions),
    app.interviewExtraQuestions,
    app.interviewChecks,
    app.interviewNotes,
  );
  // Reiter „Gespräch“: ab Einladung zum Gespräch oder sobald schon etwas notiert ist
  const showProtocol = protocol.started || (kind.interview && ["INTERVIEW", "ACCEPTED", "REJECTED"].includes(app.status));
  // Teammitglieder für die Paten-Auswahl (nur bei angenommenen Bewerbungen)
  const teamMembers =
    app.status === "ACCEPTED"
      ? (await db.user.findMany({ where: { OR: [{ isTeam: true }, { isAdmin: true }] }, select: { id: true, globalName: true, username: true }, orderBy: { username: "asc" }, take: 200 })).map((u) => ({
          id: u.id,
          name: u.globalName || u.username,
        }))
      : [];
  // Vergleich (andere laufende Bewerbungen derselben Stelle) und Mindestlängen für Nachfragen – parallel
  const wantsFollowUps = showProtocol && app.status === "INTERVIEW";
  const qIds = app.answers.map((a) => a.questionId).filter((x): x is string => !!x);
  const uploadIds = app.answers.flatMap((a) => (a.type === "FILE" && Array.isArray(a.value) ? (a.value as string[]) : []));
  const checklist = checklistFor(app.position, settings["review.checklist"]);
  const [peers, minRows, mentionable, existingUploadRows, myFollowUp, reviewChecks] = await Promise.all([
    db.application.findMany({
      where: { positionId: app.positionId, id: { not: app.id }, status: { in: ["SUBMITTED", "IN_REVIEW", "INTERVIEW"] } },
      orderBy: { submittedAt: "asc" },
      take: 8,
      select: { id: true, publicId: true, user: { select: { globalName: true, username: true } } },
    }),
    wantsFollowUps ? db.question.findMany({ where: { id: { in: qIds } }, select: { id: true, minLength: true } }) : Promise.resolve([]),
    // Für @Erwähnungen in Kommentaren
    db.user
      .findMany({ where: { isTeam: true, id: { not: me.id } }, select: { id: true, username: true, globalName: true }, orderBy: { username: "asc" }, take: 200 })
      .then((rows) => rows.map((u) => ({ id: u.id, username: u.username, name: u.globalName || u.username }))),
    uploadIds.length ? db.upload.findMany({ where: { id: { in: uploadIds } }, select: { id: true } }) : Promise.resolve([]),
    db.followUpReminder.findFirst({ where: { applicationId: app.id, userId: me.id, sentAt: null }, select: { id: true, dueAt: true, note: true } }),
    db.reviewCheck.findMany({ where: { applicationId: app.id }, select: { item: true, checkedAt: true, checkedBy: { select: { globalName: true, username: true } } } }),
  ]);
  const existingUploads = new Set(existingUploadRows.map((u) => u.id));
  const mins = new Map(minRows.map((q) => [q.id, q.minLength]));
  // Nachfragen aus der Bewerbung (knappe Antworten, Quizfehler) – nur solange das Gespräch noch ansteht
  const followUps = wantsFollowUps
    ? suggestFollowUps(
        app.answers.map((a) => ({ label: a.label, type: a.type, value: a.value, correct: a.correct, minLength: a.questionId ? mins.get(a.questionId) : null })),
        protocol.items.map((i) => i.question),
      )
    : [];

  const sections = new Map<string, typeof app.answers>();
  for (const a of app.answers) {
    const list = sections.get(a.sectionTitle) ?? [];
    list.push(a);
    sections.set(a.sectionTitle, list);
  }
  // Anonyme Erstbewertung: Identität erst nach eigenen Sternen (oder bewusst per „Trotzdem anzeigen“)
  const anonymous =
    settings["rating.anonymousFirst"] && sp.name !== "1" && !Object.keys(cleanScores(myRating?.scores, criteria)).length && ["SUBMITTED", "IN_REVIEW"].includes(app.status);
  const name = anonymous ? "Anonym" : app.user.globalName || app.user.username;

  return (
    <div className="space-y-6">
      <LiveRefresh />
      {app.applicantAwayUntil && app.applicantAwayUntil.getTime() > nowMs() && (
        <Notice tone="info" title={`Bewerber ist bis ${formatDay(app.applicantAwayUntil)} nicht erreichbar`}>
          Rückfrage-Erinnerung und Frist warten so lange. Nachrichten kommen trotzdem an.
        </Notice>
      )}
      {junior && (
        <Notice tone="info" title="Junior-Zugang">
          Du kannst lesen, kommentieren, bewerten und abstimmen. Status, Claims und Nachrichten an Bewerber macht das reguläre Team.
        </Notice>
      )}
      <Link href="/team/bewerbungen" className="nv-btn nv-btn-quiet nv-btn-sm -ml-3">
        <ArrowLeft size={14} aria-hidden /> Alle Bewerbungen
      </Link>

      <header className="flex flex-col gap-4 sm:flex-row sm:items-center">
        {anonymous ? (
          <span className="grid h-16 w-16 shrink-0 place-items-center rounded-full bg-surface-2 text-2xl text-muted" aria-hidden>
            ?
          </span>
        ) : (
          <Avatar discordId={app.user.discordId} avatar={app.user.avatar} size={64} />
        )}
        <div className="flex-1 min-w-0">
          <p className="nv-label">
            {app.position.title}
            {" // "}
            {app.publicId}
          </p>
          <h1 className="nv-headline text-4xl mt-1.5 truncate">{name}</h1>
          <p className="text-sm text-muted">
            {anonymous ? (
              <>
                Anonym bis zu deiner Bewertung ·{" "}
                <Link href={`/team/bewerbungen/${app.id}?name=1`} className="nv-link" data-testid="reveal-name">
                  Trotzdem anzeigen
                </Link>
              </>
            ) : (
              <>@{app.user.username}</>
            )}{" "}
            · eingereicht {app.submittedAt ? formatRelative(app.submittedAt) : "–"}
          </p>
          {(app.aiTags.length > 0 || aiEnabled) && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <TagPills tags={app.aiTags} size="md" />
              {aiEnabled && <RetagButton applicationId={app.id} hasTags={app.aiTags.length > 0} />}
              {app.aiTags.length > 0 && <HelpLink id="ki-tags" />}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 self-start sm:self-center">
          {peers.length > 0 && (
            <details className="relative">
              <summary className="nv-btn nv-btn-ghost nv-btn-sm list-none cursor-pointer" title="Mit einer anderen Bewerbung derselben Stelle vergleichen">
                <Columns size={14} aria-hidden /> Vergleichen
              </summary>
              <ul className="absolute right-0 z-30 mt-1.5 w-64 rounded-xl border border-line bg-surface p-1.5 shadow-[var(--nv-shadow)] text-sm">
                {peers.map((p) => (
                  <li key={p.id}>
                    <Link href={`/team/bewerbungen/vergleich?ids=${app.id},${p.id}`} className="block rounded-lg px-3 py-1.5 hover:bg-surface-2">
                      {p.user.globalName || p.user.username} <span className="text-xs text-muted">· {p.publicId}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <Link href={`/team/bewerbungen/${app.id}/druck`} className="nv-btn nv-btn-ghost nv-btn-sm" title="Druckansicht / als PDF speichern">
            <Printer size={14} aria-hidden /> PDF
          </Link>
          <StatusBadge status={app.status} className="!text-sm !px-3.5 !py-1.5" />
        </div>
      </header>

      <ClaimBox
        applicationId={app.id}
        me={{ id: me.id, isAdmin: access.isAdmin }}
        claimedBy={
          app.claimedBy
            ? { id: app.claimedBy.id, name: app.claimedBy.globalName || app.claimedBy.username, discordId: app.claimedBy.discordId, avatar: app.claimedBy.avatar }
            : null
        }
        claimedAgo={app.claimedAt ? formatRelative(app.claimedAt) : null}
      />

      {app.status === "WITHDRAWN" && app.withdrawnInReview && (
        <Notice tone="warn" icon={WarningCircle} title="Während der Bearbeitung zurückgezogen">
          {app.withdrawReason ? <>„{app.withdrawReason}“</> : "Ohne Begründung."}{" "}
          {app.withdrawAckAt
            ? `Rückzug bestätigt am ${formatDay(app.withdrawAckAt)}${ackBy ? ` von ${ackBy.globalName || ackBy.username}` : ""}.`
            : canFollowUp(app)
              ? `Du kannst unten nachfragen – der Bewerber kann bis ${formatDay(new Date(app.decidedAt!.getTime() + FOLLOW_UP_DAYS * 86_400_000))} antworten.`
              : "Die Frist für Rückfragen ist abgelaufen."}{" "}
          <HelpLink id="rueckzug" />
          {!app.withdrawAckAt && (
            <div className="mt-2">
              <AckWithdrawalButton applicationId={app.id} />
            </div>
          )}
        </Notice>
      )}

      {leftGuild && (
        <Notice tone="danger" icon={DiscordLogo} title="Bewerber ist nicht (mehr) auf dem Discord">
          DMs kommen nicht an, und für Gespräch und Rückfragen muss die Person auf dem Server sein. Der Bot hat ihr{" "}
          {app.guildLeftNotifiedAt ? `am ${formatDayTime(app.guildLeftNotifiedAt)} Uhr` : "gerade"} automatisch eine Nachricht mit
          Einladungslink ins Portal geschickt.
        </Notice>
      )}

      {app.isTest && (
        <Notice tone="warn" icon={Flask} title={`Testbewerbung${testScenarioLabel(app.testScenario) ? ` · Szenario „${testScenarioLabel(app.testScenario)}“` : ""}`}>
          Kein echter Bewerber – Nachrichten erscheinen nur im Portal, DMs und Rollen werden nicht verschickt. Löschen unter Admin-Bereich → Daten & Tests.
        </Notice>
      )}
      {app.awaitingReplySince && ["SUBMITTED", "IN_REVIEW", "INTERVIEW"].includes(app.status) && (
        <Notice
          tone={replyOverdue ? "warn" : "info"}
          icon={WarningCircle}
          title={`Offene Rückfrage seit ${formatDayTime(app.awaitingReplySince)} Uhr`}
        >
          {replyOverdue
            ? `Seit über ${settings["followup.closeDays"]} Tagen keine Antwort${app.awaitingRemindedAt ? " – trotz Erinnerung" : ""}. Vorschlag: Bewerbung schließen (ablehnen) oder nochmal nachhaken.`
            : `Das Team wartet auf eine Antwort.${app.awaitingRemindedAt ? ` Erinnerung verschickt am ${formatDayTime(app.awaitingRemindedAt)} Uhr.` : ` Kommt nichts, erinnert der Bot nach ${settings["followup.reminderDays"]} Tagen.`}`}
        </Notice>
      )}
      {app.amendedAt && (
        <Notice tone="info" icon={WarningCircle} title={`Antworten nachgereicht am ${formatDayTime(app.amendedAt)} Uhr`}>
          Der Bewerber hat vor der Bearbeitung Antworten ergänzt. Die Antworten unten sind der aktuelle Stand; KI-Einordnung und KI-Punkte wurden neu berechnet.
        </Notice>
      )}
      {(dmIssue || dmPanel || flags.length > 0 || activeBan) && (
        <div className="grid gap-2">
          {activeBan && (
            <Notice tone="danger" icon={WarningCircle} title="Nutzer ist gesperrt">
              {activeBan.reason}
              {activeBan.expiresAt ? ` (bis ${formatDay(activeBan.expiresAt)})` : " (unbefristet)"}
            </Notice>
          )}
          {dmIssue && (
            <Notice tone="danger" icon={DiscordLogo} title="Bestätigungs-DM konnte nicht zugestellt werden">
              Der Bewerber hat DMs deaktiviert oder ist nicht auf dem Server. Nachrichten erscheinen trotzdem im Portal.{" "}
              <HelpLink id="bestaetigung" />
            </Notice>
          )}
          {dmPanel && (
            <Notice tone="warn" icon={DiscordLogo} title="DMs öffnen lassen">
              <DmNoticeButton
                applicationId={app.id}
                deadline={app.dmDeadlineAt ? app.dmDeadlineAt.toISOString() : null}
                manualUsed={!!app.dmNoticeManualAt}
                hours={settings["applications.dmDeadlineHours"]}
              />{" "}
              <HelpLink id="dm-frist" />
            </Notice>
          )}
          {flags.length > 0 && (
            <Notice tone="warn" icon={WarningCircle} title="Automatische Hinweise (keine Bewertung)">
              <ul className="list-disc pl-4">
                {flags.map((f, i) => (
                  <li key={i}>{f.message}</li>
                ))}
              </ul>
              <HelpLink id="automatische-hinweise" className="mt-1.5" />
            </Notice>
          )}
        </div>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0">
          <Tabs
            id="bewerbung"
            className="nv-card overflow-hidden"
            defaultKey={openMessages ? "nachrichten" : "antworten"}
            tabs={[
              {
                key: "antworten",
                label: "Antworten",
                content: (
          <section aria-label="Antworten">
            <div className="divide-y divide-[var(--nv-border)]">
              <dl className="px-5 py-4 grid grid-cols-[minmax(0,1fr)] gap-1 sm:grid-cols-[220px_1fr] sm:gap-4">
                <dt className="text-xs text-muted">Alter</dt>
                <dd className="text-sm">{app.age ?? "–"}</dd>
                {app.quizTotal ? (
                  <>
                    <dt className="text-xs text-muted">Regel-Quiz</dt>
                    <dd className="text-sm flex flex-wrap items-center gap-2">
                      <span>
                        {app.quizCorrect} von {app.quizTotal} richtig
                      </span>
                      <QuizPill correct={app.quizCorrect} total={app.quizTotal} min={app.position.quizMinScore} />
                      {app.position.quizMinScore !== null && (app.quizCorrect ?? 0) < app.position.quizMinScore && (
                        <span className="text-xs text-[var(--tone-danger)]">unter der Mindestpunktzahl ({app.position.quizMinScore}) – nur Hinweis</span>
                      )}
                    </dd>
                  </>
                ) : null}
              </dl>
              {[...sections.entries()].map(([title, answers]) => (
                <div key={title} className="px-5 py-4">
                  <p className="nv-mono mb-3">{title}</p>
                  <dl className="space-y-4">
                    {answers.map((a) => (
                      <div key={a.id}>
                        <dt className="text-xs text-muted">{a.label}</dt>
                        <dd className="mt-1 text-sm whitespace-pre-wrap break-words">
                          {a.type === "FILE" && Array.isArray(a.value) ? (
                            <span className="flex flex-wrap gap-2">
                              {(a.value as string[]).map((uid) =>
                                !existingUploads.has(uid) ? (
                                  <span key={uid} className="grid h-28 w-28 place-items-center rounded-lg border border-dashed border-line p-2 text-center text-xs text-muted" data-testid="upload-deleted">
                                    Bild gelöscht (Löschfrist)
                                  </span>
                                ) : (
                                <a key={uid} href={`/api/uploads/${uid}`} target="_blank" rel="noopener noreferrer">
                                  {/* eslint-disable-next-line @next/next/no-img-element */}
                                  <img src={`/api/uploads/${uid}`} alt="Hochgeladenes Bild" className="h-28 rounded-lg border border-line hover:border-red-line" />
                                </a>
                                ),
                              )}
                            </span>
                          ) : a.type === "URL" && typeof a.value === "string" ? (
                            <a href={a.value} target="_blank" rel="noopener noreferrer nofollow" className="nv-link inline-flex items-center gap-1 break-all">
                              {a.value} <ArrowSquareOut size={13} aria-hidden />
                            </a>
                          ) : a.type === "QUIZ" ? (
                            <span className="inline-flex items-center gap-2">
                              {formatAnswerForDisplay(a.type, a.value as AnswerValue)}
                              {a.correct === true && <span className="text-[var(--tone-success)] text-xs">✓ richtig</span>}
                              {a.correct === false && <span className="text-[var(--tone-danger)] text-xs">✗ falsch</span>}
                            </span>
                          ) : (
                            formatAnswerForDisplay(a.type, a.value as AnswerValue)
                          )}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))}
            </div>
          </section>
                ),
              },
              ...(showProtocol
                ? [
                    {
                      key: "gespraech",
                      label: "Gespräch",
                      badge: protocol.items.filter((i) => i.checked).length || undefined,
                      content: <InterviewProtocol applicationId={app.id} protocol={protocol} meId={me.id} isAdmin={!!access?.isAdmin} suggestions={followUps} />,
                    },
                  ]
                : []),
              {
                key: "nachrichten",
                label: "Nachrichten",
                badge: app.messages.length,
                aliases: ["nachricht"],
                content: (
          <section aria-label={`Nachrichten an ${name}`}>
            <p className="px-5 pt-4 text-xs text-muted">
              Alles hier geht per Discord-DM an {name} und steht in seinem Portal. <HelpLink id="zustellung" label="Zustellstatus?" className="ml-1" />
            </p>
            {isHeldNow("team_message", settings) && (
              <p className="px-5 pt-2 text-xs text-[var(--tone-warn)]">
                🌙 Nachtruhe bis {settings["night.end"]} Uhr: Die Nachricht steht sofort im Portal, die DM geht erst um {settings["night.end"]} Uhr raus.
              </p>
            )}
            {app.messages.length > 0 && (
              <ol className="p-5 space-y-4 border-b border-line">
                {app.messages.map((m) => {
                  const fromApplicant = m.direction === "APPLICANT_TO_TEAM";
                  const person = fromApplicant ? app.user : m.author;
                  return (
                    <li key={m.id} className={cn("flex gap-3", fromApplicant && "flex-row-reverse")}>
                      <ChatAvatar direction={m.direction} person={person} botAvatarUrl={bot.avatarUrl} size={32} />
                      <div className={cn("max-w-[85%] min-w-0", fromApplicant && "text-right")}>
                        <p className="text-xs text-muted flex flex-wrap items-center gap-1.5" style={fromApplicant ? { justifyContent: "flex-end" } : undefined}>
                          <span className="font-medium text-fg-2">
                            {m.direction === "SYSTEM"
                              ? bot.name
                              : m.direction === "AI_TO_APPLICANT"
                                ? `${bot.name} (KI)`
                                : fromApplicant
                                  ? name
                                  : personName(m.author, "Team")}
                          </span>
                          <ChatRoleBadge direction={m.direction} person={person} />
                          {m.asTeam && <span className="nv-pill nv-tone-muted !text-[0.65rem] !py-0 !px-1.5">als Team gesendet</span>}
                          <span>· {formatDayTime(m.createdAt)}</span>
                        </p>
                        <div className={cn("mt-1 inline-block text-left rounded-2xl px-4 py-3 text-sm", fromApplicant ? "bg-surface-2" : "bg-card border border-line", m.flagged && "ring-1 ring-[var(--tone-danger)]")}>
                          <DiscordMarkdown text={m.body} />
                        </div>
                        {m.flagged && (
                          <p className="mt-1 text-xs text-[var(--tone-danger)]">
                            Möglicher Manipulationsversuch an der KI erkannt – Auto-Antwort wurde blockiert. <HelpLink id="manipulation" />
                          </p>
                        )}
                        {!fromApplicant && (
                          <div className="mt-1 flex items-center gap-1 flex-wrap">
                            <DeliveryBadge status={m.deliveryStatus} />
                            {m.readAt ? (
                              <span className="nv-pill nv-tone-success !text-[0.65rem] !py-0 !px-1.5" title={`Im Portal geöffnet: ${formatDayTime(m.readAt)}`} data-testid="msg-read">
                                ✓ gelesen
                              </span>
                            ) : (
                              <span className="nv-pill nv-tone-muted !text-[0.65rem] !py-0 !px-1.5" title="Der Bewerber hat die Nachricht im Portal noch nicht geöffnet (in Discord vielleicht schon)." data-testid="msg-unread">
                                noch nicht im Portal gelesen
                              </span>
                            )}
                            {(m.deliveryStatus === "FAILED" || m.deliveryStatus === "PENDING" || m.deliveryStatus === "DM_CLOSED") && (
                              <RetryDeliveryButton messageId={m.id} />
                            )}
                            {m.deliveryError && <span className="text-xs text-faint">{m.deliveryError}</span>}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
            <div className="p-5">
              <MessageComposer
                applicationId={app.id}
                publicId={app.publicId}
                templates={templates.map((t) => ({ id: t.id, category: t.category, title: t.title, body: t.body }))}
                vars={vars ?? {}}
                suggested={suggested}
                statusTargets={statusTargets}
                sender={{ name: me.globalName || me.username, avatarUrl: avatarUrl(me.discordId, me.avatar, 128), claimedByMe: app.claimedById === me.id }}
                followUp={{ reminderDays: settings["followup.reminderDays"], closeDays: settings["followup.closeDays"] }}
              />
            </div>
          </section>
                ),
              },
              ...(aiEnabled
                ? [
                    {
                      key: "ki",
                      label: "KI",
                      content: (
                        <div className="p-5">
                          <AiPanel applicationId={app.id} cachedSummary={app.aiSummary} cachedAt={app.aiSummaryAt?.toISOString() ?? null} />
                        </div>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </div>

        <aside className="space-y-4 min-w-0">
          <div className="nv-card p-5 space-y-5">
            <StatusControl applicationId={app.id} current={app.status} targets={statusTargets} kind={kind.key} />
            {interviewBlock && <p className="text-xs text-[var(--tone-warn)]">⭐ {interviewBlock}</p>}
            {(ratersInterviewBlock || ratersAcceptBlock) && (
              <p className="text-xs text-[var(--tone-warn)]" data-testid="raters-block">
                👥 {ratersInterviewBlock ?? ratersAcceptBlock}
              </p>
            )}
            {waitPlace && (
              <p className="rounded-xl border border-line bg-surface-2/40 p-3 text-xs" data-testid="waitlist-badge">
                ⏳ <strong>Warteliste Platz {waitPlace}</strong> – die Whitelist ist voll. Rollen gibt es automatisch, sobald ein Platz frei wird
                {app.waitlistedAt ? ` (wartet seit ${formatDayTime(app.waitlistedAt)})` : ""}.
              </p>
            )}
            {app.status === "ACCEPTED" && !app.waitlistedAt && app.waitlistPromotedAt && (
              <p className="text-xs text-muted">⏫ Von der Warteliste nachgerückt am {formatDayTime(app.waitlistPromotedAt)}.</p>
            )}
            {acceptRuleText(app.position) && app.status !== "ACCEPTED" && (
              <p className="text-xs text-muted">
                👀 Vier-Augen-Prinzip: {acceptRuleText(app.position)} Bisher {app.votes.filter((v) => v.value === "PRO").length} Pro-Stimme(n).
              </p>
            )}
            <HelpLink id="status" label="Was bedeuten die Status?" />
            {app.status === "REJECTED" && <ImprovementTip applicationId={app.id} tip={app.improvementTip} />}
            {checklist.length > 0 && (
              <>
                <div className="nv-divider" />
                <ReviewChecklist
                  applicationId={app.id}
                  me={me.globalName || me.username}
                  items={checklist.map((item) => {
                    const c = reviewChecks.find((r) => r.item === item);
                    return { item, by: c ? (c.checkedBy?.globalName || c.checkedBy?.username || null) : null, at: c?.checkedAt.toISOString() ?? null };
                  })}
                />
              </>
            )}
            {["SUBMITTED", "IN_REVIEW", "INTERVIEW"].includes(app.status) && <MuteControl applicationId={app.id} until={app.mutedUntil?.toISOString() ?? null} nowMs={nowMs()} />}
            <div className="nv-divider" />
            {["SUBMITTED", "IN_REVIEW", "INTERVIEW"].includes(app.status) && (
              <>
                <FollowUp
                  applicationId={app.id}
                  current={myFollowUp ? { id: myFollowUp.id, day: todayBerlin(myFollowUp.dueAt), note: myFollowUp.note } : null}
                  minDay={todayBerlin(new Date(nowMs() + 86_400_000))}
                />
                <div className="nv-divider" />
              </>
            )}
            {kind.interview && <InterviewForm applicationId={app.id} at={app.interviewAt?.toISOString() ?? null} note={app.interviewNote} />}
            {app.status === "INTERVIEW" && voiceInfo && <p className="text-xs text-muted">🎙️ Im Gesprächskanal: {voiceInfo}</p>}
            {app.status === "INTERVIEW" && suspectNoShow && (
              <p className="text-xs text-[var(--tone-warn)]">⚠ War bisher nicht im Gesprächskanal – nicht erschienen?</p>
            )}
            {app.status === "INTERVIEW" && interviewPast && <NoShowButton applicationId={app.id} count={app.noShowCount} />}
            {app.noShowCount > 0 && (
              <p className={`text-xs ${app.noShowCount >= 2 ? "text-[var(--tone-danger)]" : "text-muted"}`}>
                🚫 {app.noShowCount}× nicht zum Gespräch erschienen
              </p>
            )}
            {app.interviewAt && (
              <p className="flex items-center gap-1.5 text-xs text-muted">
                <CalendarCheck size={14} aria-hidden /> {formatDayTime(app.interviewAt)} Uhr{app.slot ? " · vom Bewerber gebucht" : ""}
              </p>
            )}
          </div>

          {app.status === "ACCEPTED" && kind.teamFeatures && (
            <div className="nv-card p-5">
              <p className="nv-mono mb-3 flex items-center justify-between gap-2">
                Einarbeitung <HelpLink id="einarbeitung" label="Was ist das?" />
              </p>
              <OnboardingPanel
                applicationId={app.id}
                items={onboardingItems(settings["onboarding.items"])}
                state={readOnboarding(app.onboarding)}
                probationUntil={app.probationUntil?.toISOString() ?? null}
                me={me.globalName || me.username}
              />
              <ProbationPanel
                applicationId={app.id}
                probationUntil={app.probationUntil?.toISOString() ?? null}
                result={app.probationResult === "PASSED" || app.probationResult === "ENDED" ? app.probationResult : null}
                decidedAt={app.probationDecidedAt?.toISOString() ?? null}
                isAdmin={!!access?.isAdmin}
                meId={me.id}
                mentorId={app.mentorId}
                team={teamMembers}
                feedback={readMentorFeedback(app.mentorFeedback)}
                feedbackDue={!!app.decidedAt && nowMs() - app.decidedAt.getTime() >= MENTOR_FEEDBACK_DAYS * 86_400_000}
              />
            </div>
          )}

          {app.feedback && (
            <div className="nv-card p-5">
              <p className="nv-mono mb-2">Feedback des Bewerbers</p>
              <p className="text-lg tracking-wider text-[var(--tone-warn)]" aria-label={`${app.feedback.rating} von 5`}>
                {"★".repeat(app.feedback.rating)}
                <span className="text-faint">{"★".repeat(5 - app.feedback.rating)}</span>
              </p>
              {app.feedback.comment && <p className="mt-1 text-sm text-fg-2 whitespace-pre-wrap">„{app.feedback.comment}“</p>}
            </div>
          )}

          <Tabs
            id="seite"
            compact
            className="nv-card overflow-hidden"
            tabs={[
              {
                key: "bewertung",
                label: "Bewertung",
                content: (
                  <div className="p-5 space-y-5">
                    <p className="nv-mono flex items-center justify-between gap-2">
                      Bewertungsbogen <HelpLink id="bewertungsbogen" label="Wie?" />
                    </p>

            <RatingPanel
              applicationId={app.id}
              criteria={criteria}
              mine={cleanScores(myRating?.scores, criteria)}
              myNote={myRating?.note ?? null}
              summary={ratingSummary}
              ai={aiView}
              bot={bot}
              isAdmin={access.isAdmin}
              consentGrantedAt={app.aiConsentAnswer === "granted" ? (app.aiConsentAnsweredAt?.toISOString() ?? null) : null}
              blind={blindRating}
              requiredRaters={settings["rating.requiredRaters"]}
              disagreeAt={settings["rating.disagreeAt"]}
              raters={app.ratings
                .filter((r) => r.userId !== me.id || Object.keys(cleanScores(r.scores, criteria)).length)
                .map((r) => ({ name: r.user.globalName || r.user.username, avg: summarizeRatings([r], withLegacy(criteria)).overall }))}
            />
                    {["SUBMITTED", "IN_REVIEW", "INTERVIEW"].includes(app.status) && (
                      <SecondOpinion
                        applicationId={app.id}
                        members={mentionable.filter((m) => !app.ratings.some((r) => r.userId === m.id) && !app.reviewRequests.some((r) => r.userId === m.id))}
                        open={app.reviewRequests.map((r) => ({ name: r.user.globalName || r.user.username, at: r.createdAt.toISOString() }))}
                      />
                    )}
                    <div className="nv-divider" />
                    <p className="nv-mono flex items-center justify-between gap-2">
                      Abstimmung <HelpLink id="abstimmung" label="Wofür?" />
                    </p>

            <VotePanel
              applicationId={app.id}
              mine={myVote}
              votes={app.votes.map((v) => ({ value: v.value, name: v.user.globalName || v.user.username }))}
            />
                  </div>
                ),
              },
              {
                key: "kommentare",
                label: "Kommentare",
                badge: app.comments.length,
                content: (
                  <div className="p-5">

            <ul className="space-y-3 mb-4">
              {app.comments.length === 0 && <li className="text-sm text-muted">Noch keine Kommentare.</li>}
              {app.comments.map((c) => (
                <li key={c.id} className="text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs text-muted">
                      {c.author?.globalName ?? c.author?.username ?? "Gelöscht"} · {formatRelative(c.createdAt)}
                    </p>
                    {(c.authorId === me.id || access.isAdmin) && <DeleteCommentButton commentId={c.id} />}
                  </div>
                  <p className="mt-0.5 whitespace-pre-wrap text-fg-2">
                    {c.body.split(/(@[a-z0-9._]{2,32})/gi).map((part, i) =>
                      i % 2 ? (
                        <span key={i} className="text-red-text font-medium">
                          {part}
                        </span>
                      ) : (
                        part
                      ),
                    )}
                  </p>
                </li>
              ))}
            </ul>
            <CommentBox applicationId={app.id} members={mentionable} />
                  </div>
                ),
              },
              {
                key: "profil",
                label: "Profil",
                content: (
                  <div className="p-5">

            {anonymous ? (
              <p className="text-sm text-muted" data-testid="profile-anonymous">
                Discord-Profil wird nach deiner Bewertung angezeigt (anonyme Erstbewertung).
              </p>
            ) : (
            <>
            <dl className="space-y-2 text-sm">
              <Row label="Anzeigename" value={app.user.globalName ?? "–"} />
              <Row label="Benutzername" value={`@${app.user.username}`} />
              <Row label="Discord-ID" value={<span className="font-mono text-xs">{app.user.discordId}</span>} />
              <Row label="Account erstellt" value={`${formatDay(app.user.discordCreatedAt)} (${accountAgeDays} Tage)`} />
              <Row
                label="Auf dem Server"
                value={
                  (applicantAccess?.inGuild ?? app.user.inGuild)
                    ? `seit ${formatDay(applicantAccess?.guildJoinedAt ?? app.user.guildJoinedAt)}`
                    : "nicht auf dem Server"
                }
              />
            </dl>
            <Link href={`/team/nutzer/${app.user.id}`} className="nv-btn nv-btn-ghost nv-btn-sm w-full mt-4">
              Notizen &amp; Sperren
            </Link>
            </>
            )}
          {otherApps.length > 0 && (
            <div className="mt-5 pt-4 border-t border-line">
              <p className="nv-mono mb-3">Weitere Bewerbungen</p>
              <ul className="space-y-2 text-sm">
                {otherApps.map((o) => (
                  <li key={o.id} className="flex items-center justify-between gap-2">
                    <Link href={`/team/bewerbungen/${o.id}`} className="nv-link truncate">
                      {o.position.title} · {o.publicId}
                    </Link>
                    <StatusBadge status={o.status} className="!text-[0.65rem] !py-0" />
                  </li>
                ))}
              </ul>
            </div>
          )}
                  </div>
                ),
              },
              {
                key: "verlauf",
                label: "Verlauf",
                content: (
                  <div className="p-5">

            <ol className="space-y-2 text-xs">
              {app.statusChanges.map((s) => (
                <li key={s.id} className="flex justify-between gap-2">
                  <span className="text-fg-2">
                    {s.from ? `${STATUS_LABEL[s.from]} → ` : ""}
                    {STATUS_LABEL[s.to]}
                    {s.actor && <span className="text-muted"> · {s.actor.globalName ?? s.actor.username}</span>}
                  </span>
                  <span className="text-muted whitespace-nowrap">{formatDay(s.createdAt)}</span>
                </li>
              ))}
            </ol>
                  </div>
                ),
              },
            ]}
          />

          {/* Discord-Vorschau des Nachrichtenfelds (auf breiten Bildschirmen hier, sonst direkt unter dem Feld) */}
          <div id="composer-preview-slot" className="xl:sticky xl:top-28" />
        </aside>
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted shrink-0">{label}</dt>
      <dd className="text-right min-w-0 break-words">{value}</dd>
    </div>
  );
}
