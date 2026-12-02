import { connection } from "next/server";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { buildTeamOverview, overviewToken } from "@/lib/team/overview";
import { tokenMatches } from "@/lib/whitelist/webhook";

/**
 * Team-Übersicht für jannikjbi.de (nur lesen, nur Zahlen):
 *   GET /api/team-uebersicht   Authorization: Bearer <TEAM_UEBERSICHT_TOKEN>
 * Ohne gesetztes Token oder mit falschem Token gibt es die Seite nicht (404).
 */
export async function GET(req: Request) {
  // Immer zur Laufzeit beantworten (Token aus der Umgebung), nie beim Build vorberechnen
  await connection();
  const token = overviewToken();
  if (!token || !tokenMatches(req.headers.get("authorization"), token)) {
    return new Response("Nicht gefunden", { status: 404, headers: { "cache-control": "no-store" } });
  }
  const limit = await rateLimit("team-uebersicht", 60, 60).catch(() => ({ ok: true }));
  if (!limit.ok) return Response.json({ error: "Zu viele Anfragen." }, { status: 429, headers: { "cache-control": "no-store" } });

  return Response.json(await buildTeamOverview(db), { headers: { "cache-control": "no-store" } });
}
