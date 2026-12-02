import { DiscordAPIError, HTTPError, RateLimitError, REST } from "@discordjs/rest";
import {
  Routes,
  type APIChannel,
  type APIGuildMember,
  type APIMessage,
  type RESTPostAPIChannelMessageJSONBody,
} from "discord-api-types/v10";

/** Discord-Fehlercodes, die wir gezielt behandeln. */
export const DISCORD_CODES = {
  UNKNOWN_MEMBER: 10007,
  UNKNOWN_USER: 10013,
  UNKNOWN_CHANNEL: 10003,
  MISSING_ACCESS: 50001,
  CANNOT_DM_USER: 50007,
  /** „no mutual guilds“ – kommt auch, wenn jemand auf dem Server ist, dort aber DMs ausgeschaltet hat */
  NO_MUTUAL_GUILDS: 50278,
  MISSING_PERMISSIONS: 50013,
} as const;

export type DiscordErrorKind =
  | "not_found"
  | "dm_closed"
  | "forbidden"
  | "rate_limited"
  | "server"
  | "network"
  | "config";

export class DiscordRequestError extends Error {
  constructor(
    message: string,
    public readonly kind: DiscordErrorKind,
    public readonly code?: number | string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "DiscordRequestError";
  }

  /** Lohnt sich ein erneuter Versuch? */
  get retryable() {
    return this.kind === "rate_limited" || this.kind === "server" || this.kind === "network";
  }
}

/** Übersetzt beliebige Fehler aus @discordjs/rest in einen DiscordRequestError. */
export function classifyDiscordError(err: unknown): DiscordRequestError {
  if (err instanceof DiscordRequestError) return err;
  if (err instanceof DiscordAPIError) {
    const code = err.code;
    if (code === DISCORD_CODES.CANNOT_DM_USER) {
      return new DiscordRequestError("Der Nutzer hat Direktnachrichten deaktiviert.", "dm_closed", code, err.status);
    }
    if (code === DISCORD_CODES.NO_MUTUAL_GUILDS) {
      return new DiscordRequestError("Der Nutzer hat Direktnachrichten für den Server ausgeschaltet (oder ist nicht mehr auf dem Server).", "dm_closed", code, err.status);
    }
    if (code === DISCORD_CODES.UNKNOWN_CHANNEL) {
      return new DiscordRequestError("Kanal nicht gefunden (10003) – ID falsch oder der Bot sieht den Kanal nicht.", "not_found", code, err.status);
    }
    if (code === DISCORD_CODES.UNKNOWN_MEMBER || code === DISCORD_CODES.UNKNOWN_USER || err.status === 404) {
      return new DiscordRequestError(`Nicht gefunden (${code}).`, "not_found", code, err.status);
    }
    if (code === DISCORD_CODES.MISSING_ACCESS) {
      return new DiscordRequestError("Kein Zugriff (50001) – der Bot ist nicht im Kanal oder darf ihn nicht sehen.", "forbidden", code, err.status);
    }
    if (code === DISCORD_CODES.MISSING_PERMISSIONS) {
      return new DiscordRequestError("Fehlende Rechte (50013) – der Bot braucht „Nachrichten senden“ in diesem Kanal.", "forbidden", code, err.status);
    }
    if (err.status === 401 || err.status === 403) {
      return new DiscordRequestError(`Keine Berechtigung (${code}): ${err.message}`.slice(0, 500), "forbidden", code, err.status);
    }
    if (err.status === 429) return new DiscordRequestError("Rate-Limit.", "rate_limited", code, err.status);
    if (err.status >= 500) return new DiscordRequestError(`Discord-Serverfehler ${err.status}.`, "server", code, err.status);
    // z. B. 50035 "Invalid Form Body" – Discord nennt das fehlerhafte Feld
    return new DiscordRequestError(`${err.message} (${code})`.slice(0, 800), "forbidden", code, err.status);
  }
  if (err instanceof RateLimitError) return new DiscordRequestError("Rate-Limit.", "rate_limited", undefined, 429);
  if (err instanceof HTTPError) {
    return new DiscordRequestError(`HTTP ${err.status}`, err.status >= 500 ? "server" : "forbidden", undefined, err.status);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new DiscordRequestError(message, "network");
}

export interface GuildMemberInfo {
  roles: string[];
  joinedAt: Date | null;
  nick: string | null;
}

/** Schmale Schnittstelle zu Discord – im Test leicht zu ersetzen. */
export interface DiscordApi {
  /** null = Nutzer ist nicht auf dem Server. Wirft bei API-/Netzwerkfehlern. */
  getMember(guildId: string, userId: string): Promise<GuildMemberInfo | null>;
  openDm(userId: string): Promise<string>;
  postMessage(channelId: string, body: RESTPostAPIChannelMessageJSONBody): Promise<string>;
  /** Eigene Nachricht des Bots bearbeiten (z. B. Stellenaufruf aktualisieren). */
  editMessage(channelId: string, messageId: string, body: RESTPostAPIChannelMessageJSONBody): Promise<void>;
  /** Eigene Nachricht des Bots löschen. Bereits gelöschte Nachrichten sind kein Fehler. */
  deleteMessage(channelId: string, messageId: string): Promise<void>;

  addRole(guildId: string, userId: string, roleId: string, reason?: string): Promise<void>;
  removeRole(guildId: string, userId: string, roleId: string, reason?: string): Promise<void>;
  /** Server-Namen setzen (null = zurücksetzen). Geht nicht beim Server-Besitzer/höheren Rollen. */
  setNick(guildId: string, userId: string, nick: string | null, reason?: string): Promise<void>;
  /** Gibt es die Nachricht noch? false = gelöscht/nicht gefunden. Wirft bei anderen Fehlern. */
  messageExists?(channelId: string, messageId: string): Promise<boolean>;
  /** Alle Mitglieder (seitenweise, je 1000). Braucht den „Server Members Intent“ des Bots. */
  listMembers?(guildId: string, after?: string): Promise<{ userId: string; roles: string[] }[]>;
  /** Bann auf dem Server (null = nicht gebannt). Wirft, wenn der Bot keine Bans lesen darf. */
  getBan?(guildId: string, userId: string): Promise<{ reason: string | null } | null>;
  /** Server-Event anlegen/ändern/löschen (Gesprächstermine) */
  createEvent?(guildId: string, event: GuildEventInput): Promise<string>;
  updateEvent?(guildId: string, eventId: string, event: Partial<GuildEventInput>): Promise<void>;
  deleteEvent?(guildId: string, eventId: string): Promise<void>;
  /** Thread an einer Nachricht starten. Gibt die Thread-ID zurück. */
  startThread(channelId: string, messageId: string, name: string, autoArchiveMinutes?: 60 | 1440 | 4320 | 10080): Promise<string>;
  /** Thread archivieren (bleibt lesbar, eine neue Nachricht holt ihn zurück). */
  archiveThread(threadId: string): Promise<void>;
  /** Privaten Thread (ohne Startnachricht) anlegen – nur eingeladene Mitglieder und Leute mit „Threads verwalten“ sehen ihn. */
  createPrivateThread?(channelId: string, name: string, autoArchiveMinutes?: 60 | 1440 | 4320 | 10080): Promise<string>;
  /** Person zu einem Thread hinzufügen. */
  addThreadMember?(threadId: string, userId: string): Promise<void>;
  /** Thread archivieren und sperren (nur noch lesbar). Gelöschte Threads sind kein Fehler. */
  closeThread?(threadId: string): Promise<void>;
}

export interface GuildEventInput {
  name: string;
  description?: string;
  location: string;
  /** Sprachkanal: Event hängt direkt am Kanal (Ein-Klick-Beitreten), sonst externer Ort */
  channelId?: string | null;
  start: Date;
  end: Date;
}

export const eventBody = (e: Partial<GuildEventInput>) => ({
  ...(e.name !== undefined ? { name: e.name.slice(0, 100) } : {}),
  ...(e.description !== undefined ? { description: e.description.slice(0, 1000) } : {}),
  // Sprachkanal (entity_type 2) oder externer Ort (3) – beim Ändern wird ggf. umgestellt
  ...(e.channelId
    ? { entity_type: 2, channel_id: e.channelId, entity_metadata: null }
    : e.location !== undefined
      ? { entity_type: 3, channel_id: null, entity_metadata: { location: e.location.slice(0, 100) } }
      : {}),
  ...(e.start ? { scheduled_start_time: e.start.toISOString() } : {}),
  ...(e.end ? { scheduled_end_time: e.end.toISOString() } : {}),
});

/** DM-Kanal-ID pro Nutzer (ändert sich bei Discord nicht) – spart einen Aufruf pro DM */
const dmChannels = new Map<string, string>();

export function createDiscordApi(token: string, opts: { timeoutMs?: number } = {}): DiscordApi {
  const rest = new REST({ version: "10", timeout: opts.timeoutMs ?? 8000, retries: 2 }).setToken(token);

  return {
    async getMember(guildId, userId) {
      try {
        const m = (await rest.get(Routes.guildMember(guildId, userId))) as APIGuildMember;
        return { roles: m.roles, joinedAt: m.joined_at ? new Date(m.joined_at) : null, nick: m.nick ?? null };
      } catch (err) {
        const e = classifyDiscordError(err);
        if (e.kind === "not_found") return null;
        throw e;
      }
    },
    async messageExists(channelId, messageId) {
      try {
        await rest.get(Routes.channelMessage(channelId, messageId));
        return true;
      } catch (err) {
        const e = classifyDiscordError(err);
        if (e.kind === "not_found") return false;
        throw e;
      }
    },
    async listMembers(guildId, after) {
      try {
        const query = new URLSearchParams({ limit: "1000", ...(after ? { after } : {}) });
        const list = (await rest.get(Routes.guildMembers(guildId), { query })) as APIGuildMember[];
        return list.filter((m) => m.user).map((m) => ({ userId: m.user!.id, roles: m.roles }));
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async openDm(userId) {
      const known = dmChannels.get(userId);
      if (known) return known;
      try {
        const ch = (await rest.post(Routes.userChannels(), { body: { recipient_id: userId } })) as APIChannel;
        if (dmChannels.size > 2000) dmChannels.clear();
        dmChannels.set(userId, ch.id);
        return ch.id;
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async postMessage(channelId, body) {
      try {
        const msg = (await rest.post(Routes.channelMessages(channelId), { body })) as APIMessage;
        return msg.id;
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async editMessage(channelId, messageId, body) {
      try {
        await rest.patch(Routes.channelMessage(channelId, messageId), { body });
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async deleteMessage(channelId, messageId) {
      try {
        await rest.delete(Routes.channelMessage(channelId, messageId));
      } catch (err) {
        const e = classifyDiscordError(err);
        if (e.kind === "not_found") return; // schon weg (z. B. von Hand gelöscht)
        throw e;
      }
    },
    async addRole(guildId, userId, roleId, reason) {
      try {
        await rest.put(Routes.guildMemberRole(guildId, userId, roleId), { reason });
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async removeRole(guildId, userId, roleId, reason) {
      try {
        await rest.delete(Routes.guildMemberRole(guildId, userId, roleId), { reason });
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async setNick(guildId, userId, nick, reason) {
      try {
        await rest.patch(Routes.guildMember(guildId, userId), { body: { nick }, reason });
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async getBan(guildId, userId) {
      try {
        const ban = (await rest.get(Routes.guildBan(guildId, userId))) as { reason: string | null };
        return { reason: ban.reason ?? null };
      } catch (err) {
        const e = classifyDiscordError(err);
        if (e.kind === "not_found") return null;
        throw e;
      }
    },
    async createEvent(guildId, event) {
      try {
        const ev = (await rest.post(Routes.guildScheduledEvents(guildId), {
          body: { privacy_level: 2, entity_type: 3, ...eventBody(event) },
        })) as { id: string };
        return ev.id;
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async updateEvent(guildId, eventId, event) {
      try {
        await rest.patch(Routes.guildScheduledEvent(guildId, eventId), { body: eventBody(event) });
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async deleteEvent(guildId, eventId) {
      try {
        await rest.delete(Routes.guildScheduledEvent(guildId, eventId));
      } catch (err) {
        const e = classifyDiscordError(err);
        if (e.kind === "not_found") return;
        throw e;
      }
    },
    async startThread(channelId, messageId, name, autoArchiveMinutes = 10080) {
      try {
        const ch = (await rest.post(Routes.threads(channelId, messageId), { body: { name: name.slice(0, 100), auto_archive_duration: autoArchiveMinutes } })) as APIChannel;
        return ch.id;
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async createPrivateThread(channelId, name, autoArchiveMinutes = 1440) {
      try {
        const ch = (await rest.post(Routes.threads(channelId), {
          body: { name: name.slice(0, 100), type: 12, invitable: false, auto_archive_duration: autoArchiveMinutes },
        })) as APIChannel;
        return ch.id;
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async addThreadMember(threadId, userId) {
      try {
        await rest.put(Routes.threadMembers(threadId, userId));
      } catch (err) {
        throw classifyDiscordError(err);
      }
    },
    async closeThread(threadId) {
      try {
        await rest.patch(Routes.channel(threadId), { body: { archived: true, locked: true } });
      } catch (err) {
        const e = classifyDiscordError(err);
        if (e.kind === "not_found") return;
        throw e;
      }
    },
    async archiveThread(threadId) {
      try {
        await rest.patch(Routes.channel(threadId), { body: { archived: true } });
      } catch (err) {
        const e = classifyDiscordError(err);
        if (e.kind === "not_found") return; // Thread wurde gelöscht
        throw e;
      }
    },
  };
}

let singleton: DiscordApi | null = null;

/** Prozessweite Discord-Instanz (Bot-Token aus der .env). */
export function getDiscordApi(): DiscordApi {
  if (singleton) return singleton;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new DiscordRequestError("DISCORD_BOT_TOKEN fehlt.", "config");
  singleton = createDiscordApi(token);
  return singleton;
}

/** Nur für Tests. */
export function setDiscordApiForTests(api: DiscordApi | null) {
  singleton = api;
}
