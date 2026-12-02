/**
 * Rollen & Server-Name bei Annahme bzw. wenn eine Annahme zurückgenommen wird.
 * Alles läuft über die Outbox (wiederholt bei Fehlern, sichtbar in der Bewerbung).
 */
import type { Prisma } from "@prisma/client";
import { enqueue } from "@/lib/discord/outbox-db";

/** Rollen-IDs aus „123, 456 789“ (ohne Dubletten, nur gültige Snowflakes). */
export function parseRoleIds(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter((x) => /^\d{15,25}$/.test(x)))].slice(0, 10);
}

const isSnowflake = (x: string | null | undefined): x is string => !!x && /^\d{15,25}$/.test(x);

/**
 * Alle Rollen, die bei Annahme vergeben werden: Rolle der Stelle, weitere Rollen
 * der Stelle (alle Arten) und – nur Team – die allgemeinen Zusatzrollen.
 */
export function acceptRoles(position: { acceptRoleId: string | null; acceptExtraRoleIds?: string[] | null }, extra: string): string[] {
  return [...new Set([position.acceptRoleId, ...(position.acceptExtraRoleIds ?? []), ...parseRoleIds(extra)].filter(isSnowflake))];
}

/** Rollen, die bei Annahme entfernt werden (z. B. „Einreise“) – ohne Rollen, die gleichzeitig vergeben werden. */
export function removeRolesOnAccept(position: { acceptRemoveRoleIds?: string[] | null }, granted: string[]): string[] {
  const g = new Set(granted);
  return [...new Set((position.acceptRemoveRoleIds ?? []).filter(isSnowflake))].filter((r) => !g.has(r));
}

/** Platzhalter der Willkommensnachricht. */
export function welcomeText(template: string, vars: { discordId: string; name: string; position: string }) {
  return template.replaceAll("{mention}", `<@${vars.discordId}>`).replaceAll("{name}", vars.name).replaceAll("{stelle}", vars.position);
}

export async function enqueueMemberChanges(
  tx: Prisma.TransactionClient,
  opts: {
    mode: "accept" | "revert";
    guildId: string;
    discordUserId: string;
    roles: string[];
    /** Bei Annahme entfernen, beim Zurücknehmen wieder vergeben */
    removeRoles?: string[];
    nickPrefix: string | null;
    fallbackName: string;
    applicationId: string;
    publicId: string | null;
    /** Abweichender Grund im Audit-Log von Discord (z. B. „von der Warteliste nachgerückt“) */
    reason?: string;
  },
): Promise<string[]> {
  const ids: string[] = [];
  const reason = opts.reason ?? `Bewerbung ${opts.publicId ?? ""} ${opts.mode === "accept" ? "angenommen" : "Annahme zurückgenommen"}`.trim();
  const accept = opts.mode === "accept";
  const changes: { type: "ADD_ROLE" | "REMOVE_ROLE"; roleId: string }[] = [
    ...opts.roles.map((roleId) => ({ type: accept ? ("ADD_ROLE" as const) : ("REMOVE_ROLE" as const), roleId })),
    ...(opts.removeRoles ?? []).map((roleId) => ({ type: accept ? ("REMOVE_ROLE" as const) : ("ADD_ROLE" as const), roleId })),
  ];
  for (const c of changes) {
    const job = await enqueue({ type: c.type, guildId: opts.guildId, discordUserId: opts.discordUserId, roleId: c.roleId, reason }, { tx, applicationId: opts.applicationId });
    ids.push(job.id);
  }
  if (opts.nickPrefix?.trim()) {
    const job = await enqueue(
      { type: "SET_NICK", guildId: opts.guildId, discordUserId: opts.discordUserId, prefix: opts.nickPrefix.trim(), mode: opts.mode === "accept" ? "add" : "remove", fallbackName: opts.fallbackName, reason },
      { tx, applicationId: opts.applicationId },
    );
    ids.push(job.id);
  }
  return ids;
}
