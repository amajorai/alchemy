function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

export interface DeleteCounts {
	/** Backups on the volume; null when unknown (hibernated, no access, still loading). */
	backups: number | null;
	/** Pending invitations; null when unknown. */
	invites: number | null;
	/** Members other than the owner; null when unknown. */
	members: number | null;
	/** Schedules; null when unknown. */
	schedules: number | null;
}

/**
 * What deleting a server destroys, one bullet each with the real counts
 * where they are known (v3 U11).
 */
export function deleteConsequences(
	counts: DeleteCounts,
	billed: boolean
): string[] {
	const items = [
		"The VM, the volume with all world data and the IP address are destroyed.",
	];
	items.push(
		counts.backups === null
			? "All backups on the volume are deleted."
			: `${plural(counts.backups, "backup is", "backups are")} deleted.`
	);
	if (counts.schedules === null || counts.schedules > 0) {
		items.push(
			counts.schedules === null
				? "All schedules are removed."
				: `${plural(counts.schedules, "schedule is", "schedules are")} removed.`
		);
	}
	if (counts.members !== null && counts.members > 0) {
		items.push(
			`${plural(counts.members, "member loses", "members lose")} access.`
		);
	}
	if (counts.invites !== null && counts.invites > 0) {
		items.push(
			`${plural(counts.invites, "pending invite is", "pending invites are")} revoked.`
		);
	}
	if (billed) {
		items.push("Billing for this server is canceled.");
	}
	return items;
}
