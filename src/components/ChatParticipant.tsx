import { Robot } from "@phosphor-icons/react/ssr";
import { Avatar, cn } from "@/components/ui";
import type { MessageDirection } from "@prisma/client";

export interface ChatPerson {
  discordId: string;
  avatar: string | null;
  globalName: string | null;
  username: string;
  isAdmin?: boolean;
  isTeam?: boolean;
}

/** Profilbild im Nachrichtenverlauf: Discord-Avatar, für System/KI das Profilbild des Bots. */
export function ChatAvatar({ direction, person, size = 36, botAvatarUrl }: { direction: MessageDirection; person: ChatPerson | null; size?: number; botAvatarUrl?: string | null }) {
  if (direction === "SYSTEM" || direction === "AI_TO_APPLICANT") {
    if (botAvatarUrl) {
      // eslint-disable-next-line @next/next/no-img-element
      return <img src={botAvatarUrl} alt="" width={size} height={size} loading="lazy" className="rounded-full bg-surface-2 shrink-0" style={{ width: size, height: size }} />;
    }
    return (
      <div className="shrink-0 rounded-full grid place-items-center bg-red-soft text-red-text" style={{ width: size, height: size }} aria-hidden>
        <Robot size={size / 2} />
      </div>
    );
  }
  if (person) return <Avatar discordId={person.discordId} avatar={person.avatar} size={size} />;
  // Als Team gesendet: Portal-Symbol als Profilbild
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src="/brand/bewerbung-symbol.png" alt="" width={size} height={size} loading="lazy" className="shrink-0 rounded-full object-contain bg-surface-2 border border-line" style={{ width: size, height: size, padding: size / 6 }} />
  );
}

/** Kennzeichnung, wer geantwortet hat: Admin, Team oder automatisch. */
export function ChatRoleBadge({ direction, person }: { direction: MessageDirection; person: ChatPerson | null }) {
  const label =
    direction === "SYSTEM" ? "Automatisch" : direction === "AI_TO_APPLICANT" ? "KI" : direction === "APPLICANT_TO_TEAM" ? "Bewerber" : person?.isAdmin ? "Admin" : "Team";
  const strong = label === "Admin" || label === "Team";
  return (
    <span
      className={cn(
        "nv-pill !text-[0.65rem] !py-0 !px-1.5 align-middle",
        strong ? (label === "Admin" ? "nv-pill-red" : "nv-tone-info") : "nv-tone-muted",
      )}
    >
      {label}
    </span>
  );
}

export const personName = (p: ChatPerson | null, fallback: string) => p?.globalName || p?.username || fallback;
