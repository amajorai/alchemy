"use client";

import type { FileEntry } from "@alchemy/shared/protocol";
import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@alchemy/ui/components/table";
import { cn } from "@alchemy/ui/lib/utils";
import { ArrowDown, ArrowUp, CornerLeftUp, MoreHorizontal } from "lucide-react";
import { useCallback } from "react";

import { formatAgo, formatBytes, formatDateTime } from "@/lib/panel/format";
import { modeToString } from "@/lib/panel/paths";

import { type EntryActionKey, EntryMenuItems } from "./file-actions";
import { FileIcon } from "./file-icon";

export type SortKey = "name" | "size" | "modifiedAt";
export interface SortState {
	direction: "asc" | "desc";
	key: SortKey;
}

const COLLATOR = new Intl.Collator(undefined, {
	numeric: true,
	sensitivity: "base",
});

/** Folders first, then by the chosen column. */
export function sortEntries(
	entries: FileEntry[],
	sort: SortState
): FileEntry[] {
	const factor = sort.direction === "asc" ? 1 : -1;
	return [...entries].sort((a, b) => {
		const aDir = a.type === "directory" ? 0 : 1;
		const bDir = b.type === "directory" ? 0 : 1;
		if (aDir !== bDir) {
			return aDir - bDir;
		}
		let diff = 0;
		if (sort.key === "size") {
			diff = a.size - b.size;
		} else if (sort.key === "modifiedAt") {
			diff = a.modifiedAt - b.modifiedAt;
		}
		if (diff === 0) {
			diff = COLLATOR.compare(a.name, b.name);
		}
		return diff * factor;
	});
}

function SortHeader({
	label,
	sortKey,
	sort,
	onSort,
	className,
}: {
	label: string;
	sortKey: SortKey;
	sort: SortState;
	onSort: (key: SortKey) => void;
	className?: string;
}) {
	const onClick = useCallback(() => onSort(sortKey), [onSort, sortKey]);
	const active = sort.key === sortKey;
	let ariaSort: "ascending" | "descending" | "none" = "none";
	if (active) {
		ariaSort = sort.direction === "asc" ? "ascending" : "descending";
	}
	return (
		<TableHead aria-sort={ariaSort} className={className}>
			<button
				className="inline-flex items-center gap-1 hover:text-foreground"
				onClick={onClick}
				type="button"
			>
				{label}
				{active && sort.direction === "asc" ? (
					<ArrowUp className="size-3" />
				) : null}
				{active && sort.direction === "desc" ? (
					<ArrowDown className="size-3" />
				) : null}
			</button>
		</TableHead>
	);
}

function FileRow({
	entry,
	selected,
	onToggle,
	onOpen,
	onAction,
	onContext,
}: {
	entry: FileEntry;
	selected: boolean;
	onToggle: (path: string, selected: boolean) => void;
	onOpen: (entry: FileEntry) => void;
	onAction: (key: EntryActionKey, entry: FileEntry) => void;
	onContext: (entry: FileEntry) => void;
}) {
	const onCheckedChange = useCallback(
		(checked: boolean) => onToggle(entry.path, checked),
		[entry.path, onToggle]
	);
	const open = useCallback(() => onOpen(entry), [entry, onOpen]);
	const onContextMenu = useCallback(() => onContext(entry), [entry, onContext]);
	const onDoubleClick = useCallback(
		(event: React.MouseEvent) => {
			if ((event.target as HTMLElement).closest("button, [role=checkbox]")) {
				return;
			}
			onOpen(entry);
		},
		[entry, onOpen]
	);
	return (
		<TableRow
			className={cn("group", selected && "bg-foreground/[0.06]")}
			data-state={selected ? "selected" : undefined}
			onContextMenu={onContextMenu}
			onDoubleClick={onDoubleClick}
		>
			<TableCell className="w-8">
				<Checkbox
					aria-label={`Select ${entry.name}`}
					checked={selected}
					onCheckedChange={onCheckedChange}
				/>
			</TableCell>
			<TableCell className="max-w-0">
				<button
					className="flex w-full min-w-0 items-center gap-2 text-left hover:underline"
					onClick={open}
					title={entry.name}
					type="button"
				>
					<FileIcon entry={entry} />
					<span className="truncate">{entry.name}</span>
				</button>
			</TableCell>
			<TableCell className="hidden w-24 text-right text-muted-foreground tabular-nums sm:table-cell">
				{entry.type === "directory" ? "—" : formatBytes(entry.size)}
			</TableCell>
			<TableCell
				className="hidden w-40 text-muted-foreground md:table-cell"
				title={formatDateTime(entry.modifiedAt)}
			>
				{formatAgo(entry.modifiedAt)}
			</TableCell>
			<TableCell
				className="hidden w-28 font-mono text-muted-foreground text-xs lg:table-cell"
				title={modeToString(entry.mode)}
			>
				{entry.mode}
			</TableCell>
			<TableCell className="w-10 text-right">
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button
								aria-label={`Actions for ${entry.name}`}
								size="icon-xs"
								variant="ghost"
							/>
						}
					>
						<MoreHorizontal />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-44">
						<EntryMenuItems
							entry={entry}
							onAction={onAction}
							variant="dropdown"
						/>
					</DropdownMenuContent>
				</DropdownMenu>
			</TableCell>
		</TableRow>
	);
}

export function FileTable({
	entries,
	selected,
	sort,
	showParent,
	onSort,
	onToggle,
	onToggleAll,
	onOpen,
	onUp,
	onAction,
	onContext,
}: {
	entries: FileEntry[];
	selected: Set<string>;
	sort: SortState;
	showParent: boolean;
	onSort: (key: SortKey) => void;
	onToggle: (path: string, selected: boolean) => void;
	onToggleAll: (selected: boolean) => void;
	onOpen: (entry: FileEntry) => void;
	onUp: () => void;
	onAction: (key: EntryActionKey, entry: FileEntry) => void;
	onContext: (entry: FileEntry | null) => void;
}) {
	const allSelected =
		entries.length > 0 && entries.every((e) => selected.has(e.path));
	const someSelected =
		!allSelected && entries.some((e) => selected.has(e.path));
	const onAllChange = useCallback(
		(checked: boolean) => onToggleAll(checked),
		[onToggleAll]
	);
	const onParentContext = useCallback(() => onContext(null), [onContext]);
	return (
		<Table>
			<TableHeader>
				<TableRow>
					<TableHead className="w-8">
						<Checkbox
							aria-label="Select all"
							checked={allSelected}
							disabled={entries.length === 0}
							indeterminate={someSelected}
							onCheckedChange={onAllChange}
						/>
					</TableHead>
					<SortHeader label="Name" onSort={onSort} sort={sort} sortKey="name" />
					<SortHeader
						className="hidden text-right sm:table-cell"
						label="Size"
						onSort={onSort}
						sort={sort}
						sortKey="size"
					/>
					<SortHeader
						className="hidden md:table-cell"
						label="Modified"
						onSort={onSort}
						sort={sort}
						sortKey="modifiedAt"
					/>
					<TableHead className="hidden lg:table-cell">Mode</TableHead>
					<TableHead className="w-10">
						<span className="sr-only">Actions</span>
					</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{showParent ? (
					<TableRow onContextMenu={onParentContext} onDoubleClick={onUp}>
						<TableCell />
						<TableCell colSpan={5}>
							<button
								className="flex items-center gap-2 text-muted-foreground hover:text-foreground"
								onClick={onUp}
								type="button"
							>
								<CornerLeftUp className="size-4" />
								..
							</button>
						</TableCell>
					</TableRow>
				) : null}
				{entries.map((entry) => (
					<FileRow
						entry={entry}
						key={entry.path}
						onAction={onAction}
						onContext={onContext}
						onOpen={onOpen}
						onToggle={onToggle}
						selected={selected.has(entry.path)}
					/>
				))}
			</TableBody>
		</Table>
	);
}
