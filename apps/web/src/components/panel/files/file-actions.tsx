"use client";

import type { FileEntry } from "@alchemy/shared/protocol";
import {
	ContextMenuItem,
	ContextMenuSeparator,
} from "@alchemy/ui/components/context-menu";
import {
	DropdownMenuItem,
	DropdownMenuSeparator,
} from "@alchemy/ui/components/dropdown-menu";
import {
	Archive,
	ArchiveRestore,
	Copy,
	Download,
	FolderInput,
	FolderOpen,
	KeyRound,
	type LucideIcon,
	Pencil,
	SquarePen,
	Trash2,
} from "lucide-react";
import { Fragment, useCallback } from "react";

import { isArchive } from "@/lib/panel/paths";

import { usePanel } from "../panel-context";

export type EntryActionKey =
	| "open"
	| "edit"
	| "download"
	| "rename"
	| "move"
	| "copy"
	| "compress"
	| "extract"
	| "chmod"
	| "delete";

export interface EntryAction {
	destructive?: boolean;
	icon: LucideIcon;
	key: EntryActionKey;
	label: string;
	/** Draw a separator before this item. */
	separator?: boolean;
}

/** Actions for an entry; without `canWrite` (files.write) only read actions. */
export function entryActions(entry: FileEntry, canWrite = true): EntryAction[] {
	const actions: EntryAction[] = [];
	if (entry.type === "directory") {
		actions.push({ icon: FolderOpen, key: "open", label: "Open" });
	} else {
		if (entry.editable) {
			actions.push({
				icon: SquarePen,
				key: "edit",
				label: canWrite ? "Edit" : "View",
			});
		}
		actions.push({ icon: Download, key: "download", label: "Download" });
	}
	if (!canWrite) {
		return actions;
	}
	actions.push(
		{ icon: Pencil, key: "rename", label: "Rename…", separator: true },
		{ icon: FolderInput, key: "move", label: "Move…" },
		{ icon: Copy, key: "copy", label: "Copy to…" },
		{ icon: Archive, key: "compress", label: "Compress…", separator: true }
	);
	if (entry.type === "file" && isArchive(entry.name)) {
		actions.push({ icon: ArchiveRestore, key: "extract", label: "Extract…" });
	}
	actions.push(
		{ icon: KeyRound, key: "chmod", label: "Permissions…" },
		{
			destructive: true,
			icon: Trash2,
			key: "delete",
			label: "Delete",
			separator: true,
		}
	);
	return actions;
}

function ActionItem({
	action,
	entry,
	onAction,
	variant,
}: {
	action: EntryAction;
	entry: FileEntry;
	onAction: (key: EntryActionKey, entry: FileEntry) => void;
	variant: "dropdown" | "context";
}) {
	const onClick = useCallback(
		() => onAction(action.key, entry),
		[action.key, entry, onAction]
	);
	const Icon = action.icon;
	const Item = variant === "dropdown" ? DropdownMenuItem : ContextMenuItem;
	return (
		<Item
			onClick={onClick}
			variant={action.destructive ? "destructive" : "default"}
		>
			<Icon />
			{action.label}
		</Item>
	);
}

/** Menu items for an entry, for either a dropdown or a context menu. */
export function EntryMenuItems({
	entry,
	onAction,
	variant,
}: {
	entry: FileEntry;
	onAction: (key: EntryActionKey, entry: FileEntry) => void;
	variant: "dropdown" | "context";
}) {
	const { can } = usePanel();
	const Separator =
		variant === "dropdown" ? DropdownMenuSeparator : ContextMenuSeparator;
	return (
		<>
			{entryActions(entry, can("files.write")).map((action, index) => (
				<Fragment key={action.key}>
					{action.separator && index > 0 ? <Separator /> : null}
					<ActionItem
						action={action}
						entry={entry}
						onAction={onAction}
						variant={variant}
					/>
				</Fragment>
			))}
		</>
	);
}
