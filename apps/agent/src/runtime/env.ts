import type { GameRuntimeConfig } from "@alchemy/shared/protocol";

/** Expand the templates the control plane may leave in env values. */
export function expandEnv(config: GameRuntimeConfig): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(config.env)) {
		out[key] = value.replaceAll("{{MEMORY_MB}}", String(config.memoryLimitMb));
	}
	return out;
}

/** Strip characters that must never reach the game's stdin from a console command. */
export function sanitizeCommand(command: string): string {
	let out = "";
	for (const ch of command) {
		const code = ch.codePointAt(0) ?? 0;
		if (code === 9 || (code >= 32 && code !== 127)) {
			out += ch;
		}
	}
	return out.trim();
}
