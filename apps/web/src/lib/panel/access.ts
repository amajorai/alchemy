import {
	GRANTABLE_PERMISSIONS,
	type GrantablePermission,
	hasPermission,
	IMPLIED_PERMISSIONS,
	normalizePermissions,
	type Permission,
	type ServerAccess,
} from "@alchemy/shared/permissions";

/**
 * UI helpers for sub-user permissions (F5). These only decide what to show;
 * the control plane enforces every permission itself.
 */

/** Panel tab segment → permission needed to see it ("" = Overview). */
export const TAB_PERMISSIONS: Record<string, Permission | null> = {
	"": null,
	activity: null,
	assistant: null,
	backups: "backups",
	console: "console.read",
	files: "files.read",
	mods: "mods",
	players: "players",
	schedules: "schedules",
	// Visible to every member: it holds "Leave server"; the cards are gated.
	settings: null,
	worlds: "files.read",
};

export function canSeeTab(access: ServerAccess, segment: string): boolean {
	const required = TAB_PERMISSIONS[segment];
	return required ? hasPermission(access, required) : true;
}

export interface InvitePreset {
	description: string;
	label: string;
	permissions: GrantablePermission[];
}

export const INVITE_PRESETS: readonly InvitePreset[] = [
	{
		description: "Read the console and browse files",
		label: "Viewer",
		permissions: normalizePermissions(["console.read", "files.read"]),
	},
	{
		description: "Viewer + commands, power and players",
		label: "Operator",
		permissions: normalizePermissions([
			"console.read",
			"files.read",
			"console.write",
			"power",
			"players",
		]),
	},
	{
		description: "Everything except billing and deleting",
		label: "Admin",
		permissions: [...GRANTABLE_PERMISSIONS],
	},
];

/** The preset whose permission set equals `permissions`, if any. */
export function matchingPreset(
	permissions: readonly GrantablePermission[]
): InvitePreset | null {
	const normalized = normalizePermissions(permissions).join(",");
	return (
		INVITE_PRESETS.find(
			(preset) => preset.permissions.join(",") === normalized
		) ?? null
	);
}

export interface PermissionCheckState {
	checked: boolean;
	/** Checked because another selected permission implies it (not removable). */
	implied: boolean;
	permission: GrantablePermission;
}

/** Checkbox state for each grantable permission given a selection. */
export function permissionStates(
	selected: readonly GrantablePermission[]
): PermissionCheckState[] {
	const normalized = new Set(normalizePermissions(selected));
	const impliedSet = new Set<GrantablePermission>();
	for (const permission of normalized) {
		for (const implied of IMPLIED_PERMISSIONS[permission] ?? []) {
			impliedSet.add(implied);
		}
	}
	return GRANTABLE_PERMISSIONS.map((permission) => ({
		checked: normalized.has(permission),
		implied: impliedSet.has(permission),
		permission,
	}));
}

/** Toggle one permission, keeping the result normalized (implied ones included). */
export function togglePermission(
	selected: readonly GrantablePermission[],
	permission: GrantablePermission,
	checked: boolean
): GrantablePermission[] {
	const base = normalizePermissions(selected);
	if (checked) {
		return normalizePermissions([...base, permission]);
	}
	// Unchecking keeps whatever the remaining permissions still imply.
	return normalizePermissions(base.filter((p) => p !== permission));
}

/** Whether `next` differs from `current` as a set. */
export function permissionsChanged(
	current: readonly GrantablePermission[],
	next: readonly GrantablePermission[]
): boolean {
	return (
		normalizePermissions(current).join(",") !==
		normalizePermissions(next).join(",")
	);
}
