import type { GameServerDto, ServerStatus } from "@alchemy/shared/api";
import type { PowerState } from "@alchemy/shared/protocol";
import { Chip } from "heroui-native";

import { powerMeta, statusMeta } from "@/lib/format";
import { trialChip } from "@/lib/server-extras";

export function StatusChip({ status }: { status: ServerStatus }) {
	const meta = statusMeta(status);
	return (
		<Chip color={meta.tone} size="sm" variant="soft">
			<Chip.Label>{meta.label}</Chip.Label>
		</Chip>
	);
}

export function PowerChip({ state }: { state: PowerState }) {
	const meta = powerMeta(state);
	return (
		<Chip color={meta.tone} size="sm" variant="secondary">
			<Chip.Label>{meta.label}</Chip.Label>
		</Chip>
	);
}

/** Marks a server another user shared with the signed-in user (F5). */
export function SharedChip() {
	return (
		<Chip color="default" size="sm" variant="secondary">
			<Chip.Label>Shared</Chip.Label>
		</Chip>
	);
}

/** Free-trial hours left (v4 F10); nothing for paid servers or older APIs. */
export function TrialChip({
	server,
}: {
	server: Pick<GameServerDto, "trial">;
}) {
	const view = trialChip(server);
	if (!view) {
		return null;
	}
	return (
		<Chip
			accessibilityLabel={view.accessibilityLabel}
			color={view.tone}
			size="sm"
			variant="secondary"
		>
			<Chip.Label>{view.label}</Chip.Label>
		</Chip>
	);
}
