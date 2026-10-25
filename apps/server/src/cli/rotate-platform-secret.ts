/**
 * v7 L3a: platform secret rotation helper.
 *
 *   bun apps/server/src/cli/rotate-platform-secret.ts            # print the next BETTER_AUTH_SECRETS
 *   bun apps/server/src/cli/rotate-platform-secret.ts --dry-run  # + count sealed values per key version
 *   bun apps/server/src/cli/rotate-platform-secret.ts --reseal   # re-seal every value with the current key
 *
 * Runs with the API server's environment (DATABASE_URL, BETTER_AUTH_SECRET,
 * BETTER_AUTH_SECRETS). Rotation steps: set the printed BETTER_AUTH_SECRETS
 * (new secret first), restart the API, run `--reseal` (or let the notifier
 * re-seal lazily after deliveries), confirm with `--dry-run` that no value
 * is left on the old version, then drop the old entry.
 */
import { randomBytes } from "node:crypto";

import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";

import {
	type PlatformSecret,
	SecretBox,
	sealedKeyVersion,
} from "../lib/secret-box";

/** The SecretBox purpose of notification channel targets and signing secrets. */
export const NOTIFICATION_BOX_PURPOSE = "notification-target";
const NEW_SECRET_BYTES = 32;

/** `BETTER_AUTH_SECRETS` with a new current secret prepended (next version). */
export function nextSecretsValue(
	ring: readonly PlatformSecret[],
	newSecret = randomBytes(NEW_SECRET_BYTES).toString("base64url")
): string {
	const version = Math.max(0, ...ring.map((secret) => secret.version)) + 1;
	return [{ value: newSecret, version }, ...ring]
		.map((secret) => `${secret.version}:${secret.value}`)
		.join(",");
}

/** Label of a sealed value's key: `v<version>`, `legacy` (v1 format) or `unreadable`. */
export function keyLabel(box: SecretBox, sealed: string): string {
	const version = sealedKeyVersion(sealed);
	if (version !== null) {
		return box.open(sealed) === null ? "unreadable" : `v${version}`;
	}
	return box.open(sealed) === null ? "unreadable" : "legacy";
}

export interface ResealReport {
	/** Sealed values per key label (see {@link keyLabel}). */
	byKey: Record<string, number>;
	channels: number;
	/** Values re-sealed (or that would be, with `dryRun`). */
	resealed: number;
}

/**
 * Count notification channel targets / signing secrets per key and, unless
 * `dryRun`, re-seal those on an older key with the current one. Values no
 * configured key opens are left alone (their channel needs a new target).
 */
export async function resealNotificationChannels(
	ring: readonly PlatformSecret[],
	{ dryRun }: { dryRun: boolean }
): Promise<ResealReport> {
	const box = new SecretBox(ring, NOTIFICATION_BOX_PURPOSE);
	const report: ResealReport = { byKey: {}, channels: 0, resealed: 0 };
	const cursor = NotificationChannel.find({})
		.select({ _id: 1, secret: 1, target: 1 })
		.lean<{ _id: unknown; secret: string | null; target: string }[]>()
		.cursor();
	for await (const channel of cursor) {
		report.channels += 1;
		const set: Record<string, string> = {};
		for (const field of ["target", "secret"] as const) {
			const sealed = channel[field];
			if (!sealed) {
				continue;
			}
			const label = keyLabel(box, sealed);
			report.byKey[label] = (report.byKey[label] ?? 0) + 1;
			const next = box.reseal(sealed);
			if (next) {
				set[field] = next;
			}
		}
		const count = Object.keys(set).length;
		if (count === 0) {
			continue;
		}
		report.resealed += count;
		if (!dryRun) {
			await NotificationChannel.updateOne(
				{ _id: channel._id, secret: channel.secret, target: channel.target },
				{ $set: set }
			).exec();
		}
	}
	return report;
}

function formatReport(report: ResealReport, dryRun: boolean): string {
	const keys = Object.entries(report.byKey)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([label, count]) => `  ${label}: ${count}`)
		.join("\n");
	return [
		`Notification channels: ${report.channels}`,
		"Sealed values by key:",
		keys || "  (none)",
		dryRun
			? `Would re-seal ${report.resealed} value(s) with the current key.`
			: `Re-sealed ${report.resealed} value(s) with the current key.`,
	].join("\n");
}

async function main(argv: readonly string[]): Promise<void> {
	const dryRun = argv.includes("--dry-run");
	const reseal = argv.includes("--reseal");
	const { ENV } = await import("../env.server");
	const { loadConfig } = await import("../config");
	const config = loadConfig(ENV);
	const ring = config.platformSecrets;
	const out = (line: string) => process.stdout.write(`${line}\n`);
	out(
		`Configured platform secret versions (current first): ${ring.map((secret) => secret.version).join(", ")}`
	);
	if (dryRun || reseal) {
		const { closeDb, createDb } = await import("@alchemy/db");
		await createDb({ DATABASE_URL: config.databaseUrl });
		try {
			out(
				formatReport(
					await resealNotificationChannels(ring, { dryRun: !reseal }),
					!reseal
				)
			);
		} finally {
			await closeDb();
		}
	}
	out("");
	out(
		"Next value to rotate to (new secret first; keep the old ones until re-sealed):"
	);
	out(`BETTER_AUTH_SECRETS=${nextSecretsValue(ring)}`);
	out(
		"Session cookies are signed with the current secret only: users sign in again after the switch."
	);
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		process.stderr.write(
			`${error instanceof Error ? error.message : String(error)}\n`
		);
		process.exit(1);
	});
}
