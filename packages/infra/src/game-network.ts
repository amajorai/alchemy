/**
 * Network side of the game-server stack (v4 F5, F9, F13): the extra
 * Firewall ports and the DNS records. Pure and side-effect free so the
 * stack program and the tests derive the same plan.
 *
 * A network-only change (extra ports, SFTP, vanity label) must never touch
 * the VM: nothing here feeds the Server's props (server type, image,
 * labels, user data), only the Firewall rules and the RecordSets. The
 * Firewall is referenced by the Server through its id, which stays stable
 * when its rules are updated in place.
 */
import type { GameServerStackEnv } from "@alchemy/shared/api";
import {
	DNS_RECORD_TTL_SECONDS,
	srvRecordLabel,
	srvRecordValue,
} from "@alchemy/shared/domains";
import type { GameDefinition } from "@alchemy/shared/games";
import type { ExtraPortProtocol } from "@alchemy/shared/ports";
import { parseExtraPortsEnv } from "@alchemy/shared/ports";

import type { ResolvedZone } from "./dns";
import { recordName } from "./dns";

const IPV6_PREFIX_LENGTH = /\/\d{1,3}$/;
const IPV6_ADDRESS = /^[0-9a-f:]+$/i;

export interface NetworkPort {
	readonly port: number;
	readonly protocol: ExtraPortProtocol;
}

/** Firewall-relevant knobs of the stack env (`GS_EXTRA_PORTS`, `GS_SFTP_ENABLED`). */
export interface GameNetworkOptions {
	/** Extra public ports (F13), sorted and de-duplicated by the formatter. */
	readonly extraPorts: readonly NetworkPort[];
	/** Open `SFTP_PORT`/tcp (2022, F9). */
	readonly sftpEnabled: boolean;
}

export const NO_NETWORK_EXTRAS: GameNetworkOptions = {
	extraPorts: [],
	sftpEnabled: false,
};

/** Parse the network knobs; throws on a malformed `GS_EXTRA_PORTS` (never guess). */
export const readGameNetwork = (
	env: Pick<GameServerStackEnv, "GS_EXTRA_PORTS" | "GS_SFTP_ENABLED">
): GameNetworkOptions => ({
	extraPorts: parseExtraPortsEnv(env.GS_EXTRA_PORTS),
	sftpEnabled: env.GS_SFTP_ENABLED === "1",
});

/** What a DNS record points at. Addresses are resource outputs, resolved by the stack. */
export type DnsRecordValue =
	| { readonly kind: "ipv4" }
	| { readonly kind: "ipv6" }
	| { readonly kind: "literal"; readonly value: string };

export interface DnsRecordPlan {
	/** Logical id of the RecordSet (stable: a rename would replace it). */
	readonly id: string;
	/** Name relative to the zone. */
	readonly name: string;
	readonly ttl: number;
	readonly type: "A" | "AAAA" | "SRV";
	readonly value: DnsRecordValue;
}

export interface GameDnsInput {
	/** The normalized platform DNS domain (`GS_DNS_ZONE`). */
	readonly domain: string;
	readonly game: Pick<GameDefinition, "id" | "ports">;
	/** Vanity label (`GS_HOSTNAME_LABEL`), if any. */
	readonly label: string | undefined;
	/** Whether the VM exists (its IPv6 is only known while running). */
	readonly running: boolean;
	readonly slug: string;
	readonly zone: ResolvedZone;
}

/** The game's public TCP game port when the game uses SRV (Minecraft Java: 25565). */
const srvPort = (game: GameDnsInput["game"]): number | undefined =>
	game.ports.find(
		(port) => port.name === "game" && port.protocol === "tcp" && port.public
	)?.port;

/**
 * DNS records of a game server:
 *
 * - `Dns`: A `<slug>` (always, as before v4; old addresses keep working);
 * - `Srv`: SRV `_minecraft._tcp.<slug>` for games that use SRV;
 * - with a vanity label (F5): `VanityDns` A `<label>`, `VanityDnsV6` AAAA
 *   `<label>` while the VM runs (its IPv6 changes on every wake and the
 *   waker only answers on the Floating IPv4), and `VanitySrv`.
 *
 * Removing the label removes exactly its records. A label equal to the slug
 * adds nothing but the AAAA record (the names would clash).
 */
export const gameDnsRecords = (input: GameDnsInput): DnsRecordPlan[] => {
	const records: DnsRecordPlan[] = [];
	const port = srvPort(input.game);
	const add = (
		id: string,
		host: string,
		type: DnsRecordPlan["type"],
		value: DnsRecordValue
	): void => {
		records.push({
			id,
			name: recordName(host, input.zone),
			ttl: DNS_RECORD_TTL_SECONDS,
			type,
			value,
		});
	};
	const addSrv = (id: string, host: string): void => {
		const srvLabel = srvRecordLabel(input.game.id, host);
		if (srvLabel && port !== undefined) {
			add(id, srvLabel, "SRV", {
				kind: "literal",
				value: srvRecordValue(port, `${host}.${input.domain}`),
			});
		}
	};

	add("Dns", input.slug, "A", { kind: "ipv4" });
	addSrv("Srv", input.slug);

	const { label } = input;
	if (!label) {
		return records;
	}
	if (label !== input.slug) {
		add("VanityDns", label, "A", { kind: "ipv4" });
		addSrv("VanitySrv", label);
	}
	if (input.running) {
		add("VanityDnsV6", label, "AAAA", { kind: "ipv6" });
	}
	return records;
};

/**
 * Host address of a Hetzner IPv6 network: `2a01:4f8:c17:1::/64` ->
 * `2a01:4f8:c17:1::1` (Hetzner configures `::1` on the VM). A bare
 * address is returned unchanged.
 */
export const ipv6HostAddress = (network: string): string => {
	const trimmed = network.trim();
	const base = trimmed.replace(IPV6_PREFIX_LENGTH, "");
	if (!(IPV6_ADDRESS.test(base) && base.includes(":"))) {
		throw new Error(`"${network}" is not an IPv6 network`);
	}
	if (base === trimmed) {
		return base;
	}
	return base.endsWith("::") ? `${base}1` : base;
};

/** `<label>.<domain>` when a label is set, else `<slug>.<domain>` (the connect hostname). */
export const platformHostname = (
	domain: string,
	slug: string,
	label: string | undefined
): string => `${label ?? slug}.${domain}`;
