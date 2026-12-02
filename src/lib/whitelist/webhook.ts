/**
 * Whitelist-Schnittstelle zum Spielserver – bewusst nur eine saubere Stelle,
 * kein direkter Eingriff in den Spielserver:
 *
 *  - Webhook (optional): Wird jemand auf die Whitelist gesetzt oder wieder
 *    entfernt, schickt die Outbox ein JSON-Ereignis an `WHITELIST_WEBHOOK_URL`
 *    (mit Wiederholung bei Fehlern). Signatur: Kopfzeile
 *    `X-NV-Signature: sha256=<HMAC-SHA256(body, WHITELIST_API_TOKEN)>`.
 *  - Export (optional): `GET /api/whitelist` mit `Authorization: Bearer <WHITELIST_API_TOKEN>`
 *    liefert die aktuelle Liste (Discord-IDs) und die Warteliste.
 *
 * Ohne die Umgebungsvariablen passiert nichts. Kein `server-only` – der Worker nutzt es auch.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type WhitelistEventName = "whitelist.added" | "whitelist.removed";

export interface WhitelistEvent {
  event: WhitelistEventName;
  /** ISO-Zeitpunkt des Ereignisses */
  at: string;
  discordId: string;
  name: string;
  publicId: string | null;
  position: string;
  /** „accepted“ = direkt angenommen, „waitlist“ = von der Warteliste nachgerückt, „revoked“ = Annahme zurückgenommen */
  reason: "accepted" | "waitlist" | "revoked";
}

export function webhookUrl(env: Record<string, string | undefined> = process.env): string | null {
  const u = env.WHITELIST_WEBHOOK_URL?.trim();
  return u && /^https?:\/\//i.test(u) ? u : null;
}

export function apiToken(env: Record<string, string | undefined> = process.env): string | null {
  const t = env.WHITELIST_API_TOKEN?.trim();
  return t && t.length >= 16 ? t : null;
}

export function signBody(body: string, secret: string) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** Zeitkonstanter Vergleich des Bearer-Tokens. */
export function tokenMatches(header: string | null, token: string | null) {
  if (!token || !header) return false;
  const given = header.replace(/^Bearer\s+/i, "").trim();
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type WebhookOutcome = { ok: true; status: number } | { ok: false; status: number | null; error: string; retryable: boolean };

/** Ereignis zustellen (von der Outbox aufgerufen). */
export async function deliverWebhook(
  event: WhitelistEvent,
  opts: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<WebhookOutcome> {
  const env = opts.env ?? process.env;
  const url = webhookUrl(env);
  if (!url) return { ok: false, status: null, error: "WHITELIST_WEBHOOK_URL ist nicht gesetzt.", retryable: false };
  const body = JSON.stringify(event);
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "nordverkehr-bewerbungsportal", "x-nv-event": event.event };
  const secret = apiToken(env);
  if (secret) headers["x-nv-signature"] = signBody(body, secret);
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, { method: "POST", headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
    if (res.ok) return { ok: true, status: res.status };
    // 4xx (außer 408/429): Empfänger lehnt ab – Wiederholen hilft nicht
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
    return { ok: false, status: res.status, error: `Webhook antwortet mit ${res.status}`, retryable };
  } catch (e) {
    return { ok: false, status: null, error: `Webhook nicht erreichbar: ${(e as Error).message}`.slice(0, 300), retryable: true };
  }
}
