/**
 * Zustellung von Discord-Nachrichten über eine Outbox-Tabelle.
 *
 * Jede DM, jeder Log-Post und jede Rollenvergabe wird zuerst gespeichert
 * und dann zugestellt – direkt nach der Aktion (via `after()`) und, falls das
 * scheitert, mit Backoff erneut durch den Worker. So geht nichts verloren und
 * der Zustellstatus ist an der Bewerbung sichtbar.
 */
import type { RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { classifyDiscordError, type DiscordApi } from "@/lib/discord/client";
import { isTestDiscordId } from "@/lib/discord/test-ids";
import { deliverWebhook, type WhitelistEvent } from "@/lib/whitelist/webhook";

/** "notify" = Rundmail (z. B. neue Stelle) – Fehler werden nicht einzeln geloggt */
export type DmPurpose = "confirmation" | "team_message" | "status" | "reminder" | "notify" | "autoreply" | "digest" | "draft_reminder" | "team_reminder";

export type OutboxPayload =
  | {
      type: "DM";
      discordUserId: string;
      message: RESTPostAPIChannelMessageJSONBody;
      purpose: DmPurpose;
      /** Trotz Nachtruhe sofort zustellen (z. B. Gesprächserinnerung vor Ende der Nachtruhe) */
      ignoreNight?: boolean;
    }
  | {
      type: "CHANNEL_MESSAGE";
      channelId: string;
      message: RESTPostAPIChannelMessageJSONBody;
      /** Nach dem Posten einen Thread an der Nachricht starten (Name) */
      startThread?: string;
      /** Kanal ist ein Thread: nach dem Posten archivieren */
      archiveThread?: boolean;
      /** Trotz Nachtruhe sofort (z. B. Admin-Knopf) */
      ignoreNight?: boolean;
      /** Art des Posts (Nachtruhe-Einstellung, lib/night.ts); ohne Angabe = Bot-Log */
      kind?: "botlog" | "applications" | "threads" | "summary" | "changelog";
    }
  | { type: "ADD_ROLE"; guildId: string; discordUserId: string; roleId: string; reason?: string }
  | { type: "REMOVE_ROLE"; guildId: string; discordUserId: string; roleId: string; reason?: string }
  /** Präfix vor den Server-Namen setzen bzw. wieder entfernen (aktueller Name wird beim Ausführen gelesen) */
  | { type: "SET_NICK"; guildId: string; discordUserId: string; prefix: string; mode: "add" | "remove"; fallbackName: string; reason?: string }
  /** Whitelist-Ereignis an den Spielserver (lib/whitelist/webhook.ts) */
  | { type: "WEBHOOK"; event: WhitelistEvent };

/** Discord erlaubt höchstens 32 Zeichen im Server-Namen. */
export function nickWithPrefix(current: string, prefix: string, mode: "add" | "remove"): string | null | undefined {
  const p = prefix.trim();
  if (!p) return undefined;
  const has = current.startsWith(`${p} `) || current === p;
  if (mode === "add") return has ? undefined : `${p} ${current}`.slice(0, 32);
  if (!has) return undefined;
  const rest = current.slice(p.length).trim();
  return rest || null;
}

export interface OutboxJobLike {
  id: string;
  type: OutboxPayload["type"];
  payload: unknown;
  attempts: number;
  maxAttempts: number;
  messageId: string | null;
  applicationId: string | null;
}

export type JobOutcome =
  | { kind: "done"; result: Record<string, string> }
  | { kind: "retry"; error: string; runAt: Date }
  | { kind: "failed"; error: string; dmClosed: boolean };

export interface OutboxStore {
  complete(job: OutboxJobLike, result: Record<string, string>): Promise<void>;
  reschedule(job: OutboxJobLike, error: string, runAt: Date): Promise<void>;
  fail(job: OutboxJobLike, error: string, opts: { dmClosed: boolean }): Promise<void>;
}

/** 30 s, 2 min, 10 min, 30 min, 2 h … */
export function backoffMs(attempt: number): number {
  const steps = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];
  return steps[Math.min(attempt, steps.length - 1)];
}

export async function executeJob(
  job: OutboxJobLike,
  api: DiscordApi,
  now: () => Date = () => new Date(),
): Promise<JobOutcome> {
  const payload = job.payload as OutboxPayload;
  try {
    switch (payload.type) {
      case "DM": {
        // Testbewerber: kein echter Account → nie zustellen
        if (isTestDiscordId(payload.discordUserId)) return { kind: "done", result: { skipped: "test" } };
        const channelId = await api.openDm(payload.discordUserId);
        const messageId = await api.postMessage(channelId, payload.message);
        return { kind: "done", result: { channelId, messageId } };
      }
      case "CHANNEL_MESSAGE": {
        const messageId = await api.postMessage(payload.channelId, payload.message);
        const result: Record<string, string> = { messageId };
        // Thread/Archiv sind Beiwerk: scheitern sie (fehlende Rechte), gilt die Nachricht trotzdem als zugestellt
        if (payload.startThread) {
          try {
            result.threadId = await api.startThread(payload.channelId, messageId, payload.startThread);
          } catch (err) {
            result.threadError = classifyDiscordError(err).message;
          }
        }
        if (payload.archiveThread) await api.archiveThread(payload.channelId).catch(() => {});
        return { kind: "done", result };
      }
      case "ADD_ROLE": {
        if (isTestDiscordId(payload.discordUserId)) return { kind: "done", result: { skipped: "test" } };
        await api.addRole(payload.guildId, payload.discordUserId, payload.roleId, payload.reason);
        return { kind: "done", result: { roleId: payload.roleId } };
      }
      case "REMOVE_ROLE": {
        if (isTestDiscordId(payload.discordUserId)) return { kind: "done", result: { skipped: "test" } };
        try {
          await api.removeRole(payload.guildId, payload.discordUserId, payload.roleId, payload.reason);
        } catch (err) {
          // Person nicht mehr auf dem Server bzw. Rolle weg → nichts mehr zu entfernen (keine Störung)
          if (classifyDiscordError(err).status === 404) return { kind: "done", result: { skipped: "gone" } };
          throw err;
        }
        return { kind: "done", result: { roleId: payload.roleId } };
      }
      case "SET_NICK": {
        if (isTestDiscordId(payload.discordUserId)) return { kind: "done", result: { skipped: "test" } };
        const member = await api.getMember(payload.guildId, payload.discordUserId);
        if (!member) return { kind: "done", result: { skipped: "not_in_guild" } };
        const next = nickWithPrefix(member.nick ?? payload.fallbackName, payload.prefix, payload.mode);
        if (next === undefined) return { kind: "done", result: { skipped: "unchanged" } };
        try {
          await api.setNick(payload.guildId, payload.discordUserId, next, payload.reason);
        } catch (err) {
          // Server-Besitzer / höhere Rolle: Discord verbietet es – nur Kosmetik, keine Störung
          const e = classifyDiscordError(err);
          if (e.kind === "forbidden" || e.status === 404) return { kind: "done", result: { skipped: "forbidden", error: e.message.slice(0, 200) } };
          throw err;
        }
        return { kind: "done", result: { nick: next ?? "" } };
      }
      case "WEBHOOK": {
        if (isTestDiscordId(payload.event.discordId)) return { kind: "done", result: { skipped: "test" } };
        const r = await deliverWebhook(payload.event);
        if (r.ok) return { kind: "done", result: { status: String(r.status) } };
        if (r.retryable && job.attempts + 1 < job.maxAttempts) return { kind: "retry", error: r.error, runAt: new Date(now().getTime() + backoffMs(job.attempts)) };
        return { kind: "failed", error: r.error, dmClosed: false };
      }
      default:
        return { kind: "failed", error: "Unbekannter Job-Typ", dmClosed: false };
    }
  } catch (err) {
    const e = classifyDiscordError(err);
    if (e.kind === "dm_closed") return { kind: "failed", error: e.message, dmClosed: true };
    const nextAttempt = job.attempts + 1;
    if (e.retryable && nextAttempt < job.maxAttempts) {
      return { kind: "retry", error: e.message, runAt: new Date(now().getTime() + backoffMs(job.attempts)) };
    }
    return { kind: "failed", error: e.message, dmClosed: false };
  }
}

export async function processJob(job: OutboxJobLike, api: DiscordApi, store: OutboxStore, now?: () => Date) {
  const outcome = await executeJob(job, api, now);
  switch (outcome.kind) {
    case "done":
      await store.complete(job, outcome.result);
      break;
    case "retry":
      await store.reschedule(job, outcome.error, outcome.runAt);
      break;
    case "failed":
      await store.fail(job, outcome.error, { dmClosed: outcome.dmClosed });
      break;
  }
  return outcome;
}
