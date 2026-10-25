import type { ActorType } from "@alchemy/shared/api-keys";
import {
	Archive,
	Bot,
	CalendarClock,
	CreditCard,
	FileText,
	History,
	KeyRound,
	LogIn,
	type LucideIcon,
	Moon,
	Power,
	Puzzle,
	Server,
	Settings,
	ShieldCheck,
	SquareTerminal,
	UserPlus,
	Users,
} from "lucide-react";

/**
 * Icons and actor wording shared by the server Activity tab and the
 * account audit log (v6 L8).
 */
const ICONS: [prefix: string, icon: LucideIcon][] = [
	["account.sign_in", LogIn],
	["account.api_key", KeyRound],
	["account.session", LogIn],
	["account", ShieldCheck],
	["power", Power],
	["files", FileText],
	["backup", Archive],
	["console", SquareTerminal],
	["command", SquareTerminal],
	["billing", CreditCard],
	["hibernat", Moon],
	["wake", Moon],
	["ai", Bot],
	["server.updated", Settings],
	["schedule", CalendarClock],
	["players", Users],
	["mods", Puzzle],
	["members", UserPlus],
	["server", Server],
	["provision", Server],
];

export function activityIcon(entry: {
	metadata?: Record<string, unknown>;
	type: string;
}): LucideIcon {
	if (entry.metadata?.via === "ai") {
		return Bot;
	}
	const type = entry.type.toLowerCase();
	return ICONS.find(([prefix]) => type.startsWith(prefix))?.[1] ?? History;
}

/** "via API key" / "via SFTP" / "by a schedule" for v4 entries (`actorType`). */
export function actorVia(entry: { actorType?: ActorType }): string | null {
	switch (entry.actorType) {
		case "api_key":
			return "via API key";
		case "sftp":
			return "via SFTP";
		case "schedule":
			return "by a schedule";
		case "waker":
			return "by a player joining";
		default:
			return null;
	}
}
