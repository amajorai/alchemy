import { z } from "zod";

import type { GameDefinition, GameId } from "./games";
import { SFTP_PORT } from "./sftp";

/**
 * Extra port allocations (v4 F13): up to {@link MAX_EXTRA_PORTS} additional
 * public ports per server for plugins and mods that listen on their own
 * port (Geyser for Bedrock clients, Simple Voice Chat, BlueMap's web map).
 * They are stored on the server (`extraPorts`), appended to
 * `GameRuntimeConfig.ports` (so every agent, old ones included, publishes
 * them with `docker run -p <port>:<port>/<proto>`), passed to the stack as
 * `GS_EXTRA_PORTS` (see {@link formatExtraPortsEnv}) and opened on the
 * Hetzner Firewall. A change triggers a network redeploy (firewall) plus
 * `config.apply { restart: false }` (applied on the next game restart).
 *
 *   PATCH /api/servers/:id { extraPorts: ExtraPortInput[] } -> GameServerDto [settings]
 *
 * The waker does not listen on extra ports: they never wake a server.
 */

export const MAX_EXTRA_PORTS = 5;
/** Custom ports must be inside this range (unprivileged, below the ephemeral range). */
export const EXTRA_PORT_MIN = 1024;
export const EXTRA_PORT_MAX = 32_767;
/**
 * Ports never allocatable: SSH, the agent's SFTP port, and well-known
 * service ports inside the range that the VM itself may use.
 */
export const RESERVED_PORTS = [
	22,
	SFTP_PORT,
	2375,
	2376,
	3306,
	5432,
	6379,
] as const;

export const ExtraPortProtocolSchema = z.enum(["tcp", "udp"]);
export type ExtraPortProtocol = z.infer<typeof ExtraPortProtocolSchema>;

export const EXTRA_PORT_PRESETS = {
	bluemap: {
		description: "BlueMap web map (open http://<address>:8100)",
		games: ["minecraft-java"],
		label: "BlueMap",
		port: 8100,
		protocol: "tcp",
	},
	geyser: {
		description: "Geyser: let Bedrock players join your Java server",
		games: ["minecraft-java"],
		label: "Geyser (Bedrock)",
		port: 19_132,
		protocol: "udp",
	},
	"simple-voice-chat": {
		description: "Simple Voice Chat mod/plugin",
		games: ["minecraft-java"],
		label: "Simple Voice Chat",
		port: 24_454,
		protocol: "udp",
	},
} as const satisfies Record<
	string,
	{
		description: string;
		games: readonly GameId[];
		label: string;
		port: number;
		protocol: ExtraPortProtocol;
	}
>;
export type ExtraPortPreset = keyof typeof EXTRA_PORT_PRESETS;
export const EXTRA_PORT_PRESET_IDS = Object.keys(
	EXTRA_PORT_PRESETS
) as ExtraPortPreset[];
export const ExtraPortPresetSchema = z.enum(
	EXTRA_PORT_PRESET_IDS as [ExtraPortPreset, ...ExtraPortPreset[]]
);

const LABEL = /^[\w .()-]{1,32}$/;

export const ExtraPortSchema = z.object({
	/** Short display name ("Geyser (Bedrock)", "Dynmap"). */
	label: z.string().trim().regex(LABEL),
	port: z.number().int().min(1).max(65_535),
	/** Preset it came from, or null for a custom port. */
	preset: ExtraPortPresetSchema.nullable(),
	protocol: ExtraPortProtocolSchema,
});
export type ExtraPort = z.infer<typeof ExtraPortSchema>;

/** Input item of `PATCH /api/servers/:id { extraPorts }`: a preset, or a custom port. */
export const ExtraPortInputSchema = z.union([
	z.object({ preset: ExtraPortPresetSchema }),
	z.object({
		label: z.string().trim().regex(LABEL),
		port: z.number().int().min(EXTRA_PORT_MIN).max(EXTRA_PORT_MAX),
		protocol: ExtraPortProtocolSchema,
	}),
]);
export type ExtraPortInput = z.infer<typeof ExtraPortInputSchema>;

/** Expand an input item into a stored {@link ExtraPort}. */
export function resolveExtraPort(input: ExtraPortInput): ExtraPort {
	if ("preset" in input) {
		const preset = EXTRA_PORT_PRESETS[input.preset];
		return {
			label: preset.label,
			port: preset.port,
			preset: input.preset,
			protocol: preset.protocol,
		};
	}
	return { ...input, preset: null };
}

export type ExtraPortsError =
	| { code: "too_many"; message: string }
	| { code: "reserved"; message: string; port: number }
	| { code: "out_of_range"; message: string; port: number }
	| { code: "conflict"; message: string; port: number }
	| { code: "preset_unsupported"; message: string; preset: ExtraPortPreset };

/**
 * Validate a full list of extra ports for a game: at most MAX_EXTRA_PORTS,
 * custom ports in range and not reserved, no duplicate `port/protocol`,
 * and no clash with the game's own ports (public or not). Presets must be
 * offered for the game. Returns the resolved list or the first error.
 */
export function validateExtraPorts(
	game: Pick<GameDefinition, "id" | "ports">,
	inputs: readonly ExtraPortInput[]
): { ok: true; ports: ExtraPort[] } | ({ ok: false } & ExtraPortsError) {
	if (inputs.length > MAX_EXTRA_PORTS) {
		return {
			code: "too_many",
			message: `At most ${MAX_EXTRA_PORTS} extra ports`,
			ok: false,
		};
	}
	const taken = new Set(game.ports.map((p) => `${p.port}/${p.protocol}`));
	const gamePortNumbers = new Set(game.ports.map((p) => p.port));
	const ports: ExtraPort[] = [];
	for (const input of inputs) {
		if (
			"preset" in input &&
			!(EXTRA_PORT_PRESETS[input.preset].games as readonly GameId[]).includes(
				game.id
			)
		) {
			return {
				code: "preset_unsupported",
				message: `${EXTRA_PORT_PRESETS[input.preset].label} is not available for this game`,
				ok: false,
				preset: input.preset,
			};
		}
		const port = resolveExtraPort(input);
		if ((RESERVED_PORTS as readonly number[]).includes(port.port)) {
			return {
				code: "reserved",
				message: `Port ${port.port} is reserved`,
				ok: false,
				port: port.port,
			};
		}
		if (
			port.preset === null &&
			(port.port < EXTRA_PORT_MIN || port.port > EXTRA_PORT_MAX)
		) {
			return {
				code: "out_of_range",
				message: `Ports must be between ${EXTRA_PORT_MIN} and ${EXTRA_PORT_MAX}`,
				ok: false,
				port: port.port,
			};
		}
		const key = `${port.port}/${port.protocol}`;
		if (taken.has(key) || gamePortNumbers.has(port.port)) {
			return {
				code: "conflict",
				message: `Port ${port.port}/${port.protocol} is already in use`,
				ok: false,
				port: port.port,
			};
		}
		taken.add(key);
		ports.push(port);
	}
	return { ok: true, ports };
}

const EXTRA_PORT_ITEM = /^(\d{1,5})\/(tcp|udp)$/;

/** `GS_EXTRA_PORTS` value: `"19132/udp,8100/tcp"` (sorted, deduplicated); "" for none. */
export function formatExtraPortsEnv(
	ports: readonly Pick<ExtraPort, "port" | "protocol">[]
): string {
	const items = new Set(ports.map((p) => `${p.port}/${p.protocol}`));
	return [...items]
		.sort(
			(a, b) =>
				Number.parseInt(a, 10) - Number.parseInt(b, 10) || a.localeCompare(b)
		)
		.join(",");
}

/** Parse `GS_EXTRA_PORTS`; throws on a malformed item (the stack must not guess). */
export function parseExtraPortsEnv(
	value: string | undefined
): { port: number; protocol: ExtraPortProtocol }[] {
	if (!value?.trim()) {
		return [];
	}
	return value.split(",").map((raw) => {
		const match = EXTRA_PORT_ITEM.exec(raw.trim());
		const port = match ? Number(match[1]) : Number.NaN;
		if (!match || port < 1 || port > 65_535) {
			throw new Error(`Invalid GS_EXTRA_PORTS item "${raw}"`);
		}
		return { port, protocol: match[2] as ExtraPortProtocol };
	});
}

/** Regex `GameServerStackEnvSchema.GS_EXTRA_PORTS` validates with. */
export const EXTRA_PORTS_ENV_PATTERN =
	/^(\d{1,5}\/(tcp|udp))(,\d{1,5}\/(tcp|udp)){0,9}$/;
