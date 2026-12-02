import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";

export type AuditAction =
  | "auth.login"
  | "application.submit"
  | "application.withdraw"
  | "application.claim"
  | "application.dmnotice"
  | "application.release"
  | "data.reset"
  | "data.test"
  | "application.withdraw_ack"
  | "application.status"
  | "application.interview"
  | "application.vote"
  | "application.rating"
  | "application.ai_override"
  | "application.ai_consent_granted"
  | "application.ai_consent_denied"
  | "application.print"
  | "application.slot_booked"
  | "application.interview_cancelled"
  | "application.mute"
  | "application.onboarding"
  | "application.protocol"
  | "application.feedback"
  | "application.amend"
  | "application.no_show"
  | "slot.create"
  | "slot.delete"
  | "position.auto"
  | "user.notify"
  | "user.digest"
  | "user.calendar"
  | "application.comment"
  | "application.second_opinion"
  | "application.tip"
  | "application.review_check"
  | "application.message"
  | "application.delete"
  | "application.export"
  | "application.view"
  | "position.create"
  | "position.update"
  | "position.delete"
  | "position.status"
  | "discord.role_fix"
  | "form.update"
  | "template.create"
  | "template.update"
  | "template.delete"
  | "template.reorder"
  | "user.note"
  | "user.ban"
  | "user.unban"
  | "user.export"
  | "user.delete"
  | "settings.update"
  | "settings.export"
  | "settings.import"
  | "ai.request"
  | "export.csv"
  | "retention.cleanup"
  | "suggestion.update"
  | "suggestion.delete"
  | "data.import";

export async function audit(
  action: AuditAction,
  opts: {
    actorId?: string | null;
    targetType?: string;
    targetId?: string;
    meta?: Prisma.InputJsonValue;
  } = {},
) {
  try {
    await db.auditLog.create({
      data: {
        action,
        actorId: opts.actorId ?? null,
        targetType: opts.targetType,
        targetId: opts.targetId,
        meta: opts.meta,
      },
    });
  } catch (err) {
    // Audit darf nie die eigentliche Aktion abbrechen – aber laut loggen
    console.error("[audit] Schreiben fehlgeschlagen", action, err);
  }
}

export const AUDIT_LABELS: Record<string, string> = {
  "auth.login": "Login",
  "application.submit": "Bewerbung eingereicht",
  "application.withdraw": "Bewerbung zurückgezogen",
  "application.claim": "Bewerbung geclaimt",
  "application.dmnotice": "Hinweis „DMs öffnen“ ausgelöst",
  "application.release": "Bewerbung freigegeben",
  "data.reset": "Alle Bewerbungen gelöscht",
  "data.test": "Testbewerbungen",
  "application.withdraw_ack": "Rückzug bestätigt",
  "application.status": "Status geändert",
  "application.interview": "Gesprächstermin gesetzt",
  "application.vote": "Abgestimmt",
  "application.rating": "Bewertet",
  "application.ai_override": "KI-Punkte für alte Bewerbung freigegeben",
  "application.ai_consent_granted": "Bewerber hat KI-Einschätzung erlaubt",
  "application.ai_consent_denied": "Bewerber hat KI-Einschätzung abgelehnt",
  "application.print": "Bewerbung gedruckt",
  "application.slot_booked": "Termin gebucht",
  "application.interview_cancelled": "Gespräch abgesagt (Bewerber)",
  "application.mute": "Stummgeschaltet",
  "application.onboarding": "Einarbeitung",
  "application.protocol": "Gesprächsprotokoll",
  "application.feedback": "Feedback abgegeben",
  "application.amend": "Antworten nachgereicht",
  "application.no_show": "Nicht zum Gespräch erschienen",
  "slot.create": "Gesprächstermine angelegt",
  "slot.delete": "Gesprächstermin gelöscht",
  "position.auto": "Position automatisch geöffnet/geschlossen",
  "user.notify": "Stellen-Benachrichtigung",
  "discord.role_fix": "Rolle per Abgleich geändert",
  "user.digest": "Morgen-DM an/aus",
  "user.calendar": "Kalender-Link erzeugt",
  "application.comment": "Kommentar",
  "application.second_opinion": "Zweitmeinung angefordert",
  "application.tip": "Tipp fürs nächste Mal gespeichert",
  "application.review_check": "Prüfliste abgehakt",
  "application.message": "Nachricht gesendet",
  "application.delete": "Bewerbung gelöscht",
  "application.export": "Bewerbung exportiert",
  "application.view": "Bewerbung angesehen",
  "position.create": "Position erstellt",
  "position.update": "Position bearbeitet",
  "position.delete": "Position gelöscht",
  "position.status": "Position geöffnet/geschlossen",
  "form.update": "Formular bearbeitet",
  "template.create": "Baustein erstellt",
  "template.update": "Baustein bearbeitet",
  "template.delete": "Baustein gelöscht",
  "template.reorder": "Bausteine sortiert",
  "user.note": "Notiz",
  "user.ban": "Sperre",
  "user.unban": "Sperre aufgehoben",
  "user.export": "Datenexport",
  "user.delete": "Account gelöscht",
  "settings.update": "Einstellungen",
  "settings.export": "Einstellungen exportiert",
  "settings.import": "Einstellungen importiert",
  "ai.request": "KI-Anfrage",
  "export.csv": "CSV-Export",
  "retention.cleanup": "Löschfristen",
  "suggestion.update": "Idee/Meldung bearbeitet",
  "suggestion.delete": "Idee/Meldung gelöscht",
  "data.import": "Daten aus MongoDB übernommen",
};
