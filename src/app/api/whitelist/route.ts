import { connection } from "next/server";
import { db } from "@/lib/db";
import { apiToken, tokenMatches } from "@/lib/whitelist/webhook";
import { rateLimit } from "@/lib/rate-limit";

/**
 * Whitelist-Export für den Spielserver (nur lesen):
 *   GET /api/whitelist   Authorization: Bearer <WHITELIST_API_TOKEN>
 * Antwort: aktuelle Whitelist (Discord-IDs) und Warteliste in Reihenfolge.
 * Ohne gesetztes Token gibt es den Export nicht (404).
 */
export async function GET(req: Request) {
  // Immer zur Laufzeit beantworten (Token aus der Umgebung), nie beim Build vorberechnen
  await connection();
  const token = apiToken();
  if (!token) return new Response("Nicht gefunden", { status: 404 });
  if (!tokenMatches(req.headers.get("authorization"), token)) {
    return Response.json({ error: "Nicht berechtigt." }, { status: 401, headers: { "www-authenticate": "Bearer" } });
  }
  const limit = await rateLimit("whitelist-export", 120, 60).catch(() => ({ ok: true }));
  if (!limit.ok) return Response.json({ error: "Zu viele Anfragen." }, { status: 429 });

  const apps = await db.application.findMany({
    where: { status: "ACCEPTED", isTest: { not: true }, position: { type: { key: "whitelist" } } },
    orderBy: [{ waitlistedAt: "asc" }, { decidedAt: "asc" }, { id: "asc" }],
    select: { publicId: true, decidedAt: true, waitlistedAt: true, waitlistPromotedAt: true, user: { select: { discordId: true, globalName: true, username: true } } },
    take: 20_000,
  });
  const row = (a: (typeof apps)[number]) => ({ discordId: a.user.discordId, name: a.user.globalName || a.user.username, publicId: a.publicId });
  const players = apps.filter((a) => !a.waitlistedAt).map((a) => ({ ...row(a), since: (a.waitlistPromotedAt ?? a.decidedAt)?.toISOString() ?? null }));
  const waitlist = apps.filter((a) => a.waitlistedAt).map((a, i) => ({ ...row(a), place: i + 1, since: a.waitlistedAt!.toISOString() }));
  return Response.json(
    { updatedAt: new Date().toISOString(), count: players.length, players, waitlist },
    { headers: { "cache-control": "no-store" } },
  );
}
