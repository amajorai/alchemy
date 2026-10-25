"use client";

import type { FileEntry } from "@alchemy/shared/protocol";
import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@alchemy/ui/components/breadcrumb";
import { Button } from "@alchemy/ui/components/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@alchemy/ui/components/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import { Input } from "@alchemy/ui/components/input";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { cn } from "@alchemy/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import {
	Archive,
	ArchiveRestore,
	ChevronDown,
	Copy,
	Download,
	FilePlus,
	FolderInput,
	FolderPlus,
	FolderUp,
	HardDrive,
	Link as LinkIcon,
	Plus,
	RefreshCw,
	Search,
	Trash2,
	Upload,
	X,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	dragHasFiles,
	filesFromDataTransfer,
	filesFromInput,
} from "@/lib/panel/dropped-files";
import {
	editorReturnDir,
	type RememberedFileSearch,
	rememberFileSearch,
	restoredFileSearch,
} from "@/lib/panel/file-search";
import { formatBytes } from "@/lib/panel/format";
import {
	dirname,
	filesHref,
	isArchive,
	normalizePath,
	parseLineParam,
	pathSegments,
} from "@/lib/panel/paths";
import { panelKeys } from "@/lib/panel/queries";
import { useUploads } from "@/lib/panel/use-uploads";

import { usePanel } from "../panel-context";
import type { EntryActionKey } from "./file-actions";
import { EntryMenuItems } from "./file-actions";
import { type FileDialogState, FileDialogs } from "./file-dialogs";
import { FileEditor } from "./file-editor";
import {
	EMPTY_FILE_SEARCH,
	FileSearchBox,
	FileSearchResults,
	type FileSearchState,
} from "./file-search";
import {
	FileTable,
	type SortKey,
	type SortState,
	sortEntries,
} from "./file-table";
import { UploadQueue } from "./upload-queue";
import { useFileOps } from "./use-file-ops";

function triggerDownload(url: string) {
	const a = document.createElement("a");
	a.href = url;
	a.rel = "noopener";
	a.click();
}

function PathBreadcrumb({ base, dir }: { base: string; dir: string }) {
	const segments = pathSegments(dir);
	return (
		<Breadcrumb className="min-w-0">
			<BreadcrumbList className="flex-nowrap overflow-x-auto">
				<BreadcrumbItem>
					{segments.length === 0 ? (
						<BreadcrumbPage className="inline-flex items-center gap-1">
							<HardDrive className="size-3.5" /> data
						</BreadcrumbPage>
					) : (
						<BreadcrumbLink
							className="inline-flex items-center gap-1"
							render={<Link href={filesHref(base, {}) as Route} />}
						>
							<HardDrive className="size-3.5" /> data
						</BreadcrumbLink>
					)}
				</BreadcrumbItem>
				{segments.map((segment, index) => (
					<BreadcrumbItem className="shrink-0" key={segment.path}>
						<BreadcrumbSeparator />
						{index === segments.length - 1 ? (
							<BreadcrumbPage className="max-w-48 truncate">
								{segment.name}
							</BreadcrumbPage>
						) : (
							<BreadcrumbLink
								className="max-w-32 truncate"
								render={
									<Link
										href={filesHref(base, { path: segment.path }) as Route}
									/>
								}
							>
								{segment.name}
							</BreadcrumbLink>
						)}
					</BreadcrumbItem>
				))}
			</BreadcrumbList>
		</Breadcrumb>
	);
}

function SelectionBar({
	selected,
	entries,
	onClear,
	onDialog,
	serverId,
	canWrite,
}: {
	selected: string[];
	entries: FileEntry[];
	onClear: () => void;
	onDialog: (state: FileDialogState) => void;
	serverId: string;
	canWrite: boolean;
}) {
	const single =
		selected.length === 1
			? entries.find((e) => e.path === selected[0])
			: undefined;
	const singleFile = single?.type === "file" ? single : undefined;
	const onDownload = useCallback(() => {
		if (singleFile) {
			triggerDownload(api.files.downloadUrl(serverId, singleFile.path));
		}
	}, [serverId, singleFile]);
	const onMove = useCallback(
		() => onDialog({ kind: "move", paths: selected }),
		[onDialog, selected]
	);
	const onCopy = useCallback(
		() => onDialog({ kind: "copy", paths: selected }),
		[onDialog, selected]
	);
	const onCompress = useCallback(
		() => onDialog({ kind: "compress", paths: selected }),
		[onDialog, selected]
	);
	const onExtract = useCallback(() => {
		if (singleFile) {
			onDialog({ entry: singleFile, kind: "extract" });
		}
	}, [onDialog, singleFile]);
	const onDelete = useCallback(
		() => onDialog({ kind: "delete", paths: selected }),
		[onDialog, selected]
	);
	return (
		<div className="flex flex-wrap items-center gap-1 border-b px-3 py-1.5">
			<span className="mr-2 font-medium text-xs">
				{selected.length} selected
			</span>
			{singleFile ? (
				<Button onClick={onDownload} size="xs" variant="ghost">
					<Download /> Download
				</Button>
			) : null}
			{canWrite ? (
				<>
					<Button onClick={onMove} size="xs" variant="ghost">
						<FolderInput /> Move
					</Button>
					<Button onClick={onCopy} size="xs" variant="ghost">
						<Copy /> Copy
					</Button>
					<Button onClick={onCompress} size="xs" variant="ghost">
						<Archive /> Compress
					</Button>
					{singleFile && isArchive(singleFile.name) ? (
						<Button onClick={onExtract} size="xs" variant="ghost">
							<ArchiveRestore /> Extract
						</Button>
					) : null}
					<Button onClick={onDelete} size="xs" variant="destructive">
						<Trash2 /> Delete
					</Button>
				</>
			) : null}
			<Button
				aria-label="Clear selection"
				className="ml-auto"
				onClick={onClear}
				size="icon-xs"
				variant="ghost"
			>
				<X />
			</Button>
		</div>
	);
}

function emptyFolderText(canWrite: boolean): string {
	return canWrite
		? "This folder is empty. Drop files or folders here to upload."
		: "This folder is empty.";
}

function useDirectoryInput() {
	const ref = useRef<HTMLInputElement>(null);
	useEffect(() => {
		// Not in React's attribute types; enables folder picking.
		ref.current?.setAttribute("webkitdirectory", "");
		ref.current?.setAttribute("directory", "");
	}, []);
	return ref;
}

/** "New" and "Upload" toolbar menus (files.write only). */
function WriteMenus({
	onNewFile,
	onNewFolder,
	onPull,
	onPickFiles,
	onPickFolder,
}: {
	onNewFile: () => void;
	onNewFolder: () => void;
	onPull: () => void;
	onPickFiles: () => void;
	onPickFolder: () => void;
}) {
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger render={<Button size="sm" variant="outline" />}>
					<Plus /> New <ChevronDown />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-44">
					<DropdownMenuItem onClick={onNewFile}>
						<FilePlus /> New file
					</DropdownMenuItem>
					<DropdownMenuItem onClick={onNewFolder}>
						<FolderPlus /> New folder
					</DropdownMenuItem>
					<DropdownMenuItem onClick={onPull}>
						<LinkIcon /> Pull from URL
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu>
				<DropdownMenuTrigger render={<Button size="sm" />}>
					<Upload /> Upload <ChevronDown />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-44">
					<DropdownMenuItem onClick={onPickFiles}>
						<Upload /> Files
					</DropdownMenuItem>
					<DropdownMenuItem onClick={onPickFolder}>
						<FolderUp /> Folder
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	);
}

/** Context menu items for the empty area of the file table. */
function BackgroundMenuItems({
	canWrite,
	onRefresh,
	...menus
}: {
	canWrite: boolean;
	onNewFile: () => void;
	onNewFolder: () => void;
	onPull: () => void;
	onPickFiles: () => void;
	onPickFolder: () => void;
	onRefresh: () => void;
}) {
	return (
		<>
			{canWrite ? (
				<>
					<ContextMenuItem onClick={menus.onNewFile}>
						<FilePlus /> New file
					</ContextMenuItem>
					<ContextMenuItem onClick={menus.onNewFolder}>
						<FolderPlus /> New folder
					</ContextMenuItem>
					<ContextMenuItem onClick={menus.onPull}>
						<LinkIcon /> Pull from URL
					</ContextMenuItem>
					<ContextMenuSeparator />
					<ContextMenuItem onClick={menus.onPickFiles}>
						<Upload /> Upload files
					</ContextMenuItem>
					<ContextMenuItem onClick={menus.onPickFolder}>
						<FolderUp /> Upload folder
					</ContextMenuItem>
					<ContextMenuSeparator />
				</>
			) : null}
			<ContextMenuItem onClick={onRefresh}>
				<RefreshCw /> Refresh
			</ContextMenuItem>
		</>
	);
}

/** Directory browser with upload, multi-select and file operations. */
function FileBrowser({
	dir,
	base,
	onOpenFile,
	initialSearch,
	onSearchChange,
}: {
	dir: string;
	base: string;
	onOpenFile: (path: string) => void;
	/** Search restored when coming back from a result opened in the editor. */
	initialSearch: FileSearchState;
	onSearchChange: (state: FileSearchState) => void;
}) {
	const { server, can } = usePanel();
	const canWrite = can("files.write");
	const router = useRouter();
	const { refresh } = useFileOps(server.id);
	const listing = useQuery({
		queryFn: () => api.files.list(server.id, dir),
		queryKey: panelKeys.files(server.id, dir),
	});

	const [selectedSet, setSelectedSet] = useState<Set<string>>(new Set());
	const [sort, setSort] = useState<SortState>({
		direction: "asc",
		key: "name",
	});
	const [filter, setFilter] = useState("");
	const [fileSearch, setFileSearchState] =
		useState<FileSearchState>(initialSearch);
	const setFileSearch = useCallback(
		(next: FileSearchState) => {
			setFileSearchState(next);
			onSearchChange(next);
		},
		[onSearchChange]
	);
	const searching = fileSearch.text.trim() !== "";
	const [dialog, setDialog] = useState<FileDialogState | null>(null);
	const [contextEntry, setContextEntry] = useState<FileEntry | null>(null);
	const [dragging, setDragging] = useState(false);
	const dragDepth = useRef(0);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const folderInputRef = useDirectoryInput();

	// Reset selection, filter and search when navigating (not on mount, so a
	// search restored after closing the editor survives).
	const shownDir = useRef(dir);
	useEffect(() => {
		if (shownDir.current === dir) {
			return;
		}
		shownDir.current = dir;
		setSelectedSet(new Set());
		setFilter("");
		setFileSearch(EMPTY_FILE_SEARCH);
	}, [dir, setFileSearch]);

	const onUploadsSettled = useCallback(
		(dirs: string[]) => refresh([dir, ...dirs, ...dirs.map(dirname)]),
		[dir, refresh]
	);
	const uploads = useUploads(server.id, onUploadsSettled);

	// Warn before closing the tab mid-upload.
	useEffect(() => {
		if (!uploads.active) {
			return;
		}
		const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, [uploads.active]);

	const entries = listing.data?.entries;
	const visible = useMemo(() => {
		const all = entries ?? [];
		const needle = filter.trim().toLowerCase();
		const filtered = needle
			? all.filter((e) => e.name.toLowerCase().includes(needle))
			: all;
		return sortEntries(filtered, sort);
	}, [entries, filter, sort]);
	const selected = useMemo(
		() => visible.filter((e) => selectedSet.has(e.path)).map((e) => e.path),
		[selectedSet, visible]
	);

	const navigate = useCallback(
		(path: string) =>
			router.push(filesHref(base, { path }) as Route, { scroll: false }),
		[base, router]
	);
	const goUp = useCallback(() => navigate(dirname(dir)), [dir, navigate]);

	const openEntry = useCallback(
		(entry: FileEntry) => {
			if (entry.type === "directory") {
				navigate(entry.path);
			} else if (entry.editable) {
				onOpenFile(entry.path);
			} else if (canWrite && isArchive(entry.name)) {
				setDialog({ entry, kind: "extract" });
			} else {
				triggerDownload(api.files.downloadUrl(server.id, entry.path));
			}
		},
		[canWrite, navigate, onOpenFile, server.id]
	);

	const onAction = useCallback(
		(key: EntryActionKey, entry: FileEntry) => {
			switch (key) {
				case "open":
					navigate(entry.path);
					return;
				case "edit":
					onOpenFile(entry.path);
					return;
				case "download":
					triggerDownload(api.files.downloadUrl(server.id, entry.path));
					return;
				case "rename":
				case "extract":
				case "chmod":
					setDialog({ entry, kind: key });
					return;
				default:
					setDialog({ kind: key, paths: [entry.path] });
			}
		},
		[navigate, onOpenFile, server.id]
	);

	const onToggle = useCallback((path: string, checked: boolean) => {
		setSelectedSet((prev) => {
			const next = new Set(prev);
			if (checked) {
				next.add(path);
			} else {
				next.delete(path);
			}
			return next;
		});
	}, []);
	const onToggleAll = useCallback(
		(checked: boolean) =>
			setSelectedSet(checked ? new Set(visible.map((e) => e.path)) : new Set()),
		[visible]
	);
	const clearSelection = useCallback(() => setSelectedSet(new Set()), []);
	const onSort = useCallback(
		(key: SortKey) =>
			setSort((prev) => ({
				direction:
					prev.key === key && prev.direction === "asc" ? "desc" : "asc",
				key,
			})),
		[]
	);
	const closeDialog = useCallback(() => setDialog(null), []);
	const onDeleted = useCallback((paths: string[]) => {
		setSelectedSet((prev) => {
			const next = new Set(prev);
			for (const p of paths) {
				next.delete(p);
			}
			return next;
		});
	}, []);

	const onFilterChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setFilter(event.target.value),
		[]
	);
	const onRefresh = useCallback(() => listing.refetch(), [listing]);
	const openNewFile = useCallback(() => setDialog({ kind: "new-file" }), []);
	const openNewFolder = useCallback(
		() => setDialog({ kind: "new-folder" }),
		[]
	);
	const openPull = useCallback(() => setDialog({ kind: "pull" }), []);
	const pickFiles = useCallback(() => fileInputRef.current?.click(), []);
	const pickFolder = useCallback(
		() => folderInputRef.current?.click(),
		[folderInputRef]
	);
	const onInputChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => {
			uploads.enqueue(filesFromInput(event.target.files), dir);
			event.target.value = "";
		},
		[dir, uploads]
	);

	const onDragEnter = useCallback(
		(event: React.DragEvent) => {
			if (!(canWrite && dragHasFiles(event))) {
				return;
			}
			event.preventDefault();
			dragDepth.current += 1;
			setDragging(true);
		},
		[canWrite]
	);
	const onDragOver = useCallback(
		(event: React.DragEvent) => {
			if (canWrite && dragHasFiles(event)) {
				event.preventDefault();
				event.dataTransfer.dropEffect = "copy";
			}
		},
		[canWrite]
	);
	const onDragLeave = useCallback((event: React.DragEvent) => {
		if (!dragHasFiles(event)) {
			return;
		}
		dragDepth.current = Math.max(0, dragDepth.current - 1);
		if (dragDepth.current === 0) {
			setDragging(false);
		}
	}, []);
	const onDrop = useCallback(
		(event: React.DragEvent) => {
			if (!(canWrite && dragHasFiles(event))) {
				return;
			}
			event.preventDefault();
			dragDepth.current = 0;
			setDragging(false);
			// Must read DataTransfer synchronously inside the event.
			filesFromDataTransfer(event.dataTransfer)
				.then((pending) => uploads.enqueue(pending, dir))
				.catch((error: unknown) =>
					toast.error(`Couldn't read dropped files: ${errorMessage(error)}`)
				);
		},
		[canWrite, dir, uploads]
	);

	const onContext = useCallback(
		(entry: FileEntry | null) => setContextEntry(entry),
		[]
	);
	const onBackgroundContext = useCallback((event: React.MouseEvent) => {
		if (!(event.target as HTMLElement).closest("tbody tr")) {
			setContextEntry(null);
		}
	}, []);
	const totalSize = (entries ?? []).reduce(
		(sum, e) => sum + (e.type === "file" ? e.size : 0),
		0
	);

	let body: React.ReactNode;
	if (listing.isPending) {
		body = (
			<div className="space-y-2 p-3">
				{["a", "b", "c", "d", "e"].map((k) => (
					<Skeleton className="h-8" key={k} />
				))}
			</div>
		);
	} else if (listing.isError) {
		body = (
			<div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
				<p className="text-muted-foreground text-sm">
					Couldn't list /{dir}: {errorMessage(listing.error)}
				</p>
				<div className="flex gap-2">
					{dir ? (
						<Button onClick={goUp} size="sm" variant="outline">
							<FolderUp /> Up one level
						</Button>
					) : null}
					<Button onClick={onRefresh} size="sm">
						<RefreshCw /> Retry
					</Button>
				</div>
			</div>
		);
	} else {
		body = (
			<>
				<FileTable
					entries={visible}
					onAction={onAction}
					onContext={onContext}
					onOpen={openEntry}
					onSort={onSort}
					onToggle={onToggle}
					onToggleAll={onToggleAll}
					onUp={goUp}
					selected={selectedSet}
					showParent={dir !== ""}
					sort={sort}
				/>
				{visible.length === 0 ? (
					<div className="flex flex-col items-center gap-2 px-6 py-12 text-center text-muted-foreground text-sm">
						<Upload className="size-6" />
						{filter
							? `Nothing matches "${filter}".`
							: emptyFolderText(canWrite)}
					</div>
				) : null}
			</>
		);
	}

	return (
		<div className="space-y-3">
			<div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
				<PathBreadcrumb base={base} dir={dir} />
				<div className="flex flex-wrap items-center gap-1.5">
					<FileSearchBox onChange={setFileSearch} state={fileSearch} />
					<div className="relative">
						<Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
						<Input
							aria-label="Filter files"
							className="h-8 w-40 pl-7"
							onChange={onFilterChange}
							placeholder="Filter"
							value={filter}
						/>
					</div>
					{canWrite ? (
						<WriteMenus
							onNewFile={openNewFile}
							onNewFolder={openNewFolder}
							onPickFiles={pickFiles}
							onPickFolder={pickFolder}
							onPull={openPull}
						/>
					) : null}
					<Button
						aria-label="Refresh"
						disabled={listing.isFetching}
						onClick={onRefresh}
						size="icon-sm"
						variant="ghost"
					>
						<RefreshCw className={cn(listing.isFetching && "animate-spin")} />
					</Button>
				</div>
			</div>

			<input
				className="hidden"
				multiple
				onChange={onInputChange}
				ref={fileInputRef}
				type="file"
			/>
			<input
				className="hidden"
				multiple
				onChange={onInputChange}
				ref={folderInputRef}
				type="file"
			/>

			{searching ? (
				<FileSearchResults
					base={base}
					dir={dir}
					onChange={setFileSearch}
					serverId={server.id}
					state={fileSearch}
				/>
			) : null}
			<ContextMenu>
				<ContextMenuTrigger
					className="relative block select-auto rounded-xl border"
					hidden={searching}
					onContextMenu={onBackgroundContext}
					onDragEnter={onDragEnter}
					onDragLeave={onDragLeave}
					onDragOver={onDragOver}
					onDrop={onDrop}
				>
					{selected.length > 0 ? (
						<SelectionBar
							canWrite={canWrite}
							entries={visible}
							onClear={clearSelection}
							onDialog={setDialog}
							selected={selected}
							serverId={server.id}
						/>
					) : null}
					{body}
					{dragging ? (
						<div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-xl border border-foreground/60 border-dashed bg-background/80 backdrop-blur-[1px]">
							<Upload className="size-6 text-foreground" />
							<p className="font-medium text-sm">Drop to upload to /{dir}</p>
							<p className="text-muted-foreground text-xs">
								Folders keep their structure
							</p>
						</div>
					) : null}
				</ContextMenuTrigger>
				<ContextMenuContent className="w-48">
					{contextEntry ? (
						<EntryMenuItems
							entry={contextEntry}
							onAction={onAction}
							variant="context"
						/>
					) : (
						<BackgroundMenuItems
							canWrite={canWrite}
							onNewFile={openNewFile}
							onNewFolder={openNewFolder}
							onPickFiles={pickFiles}
							onPickFolder={pickFolder}
							onPull={openPull}
							onRefresh={onRefresh}
						/>
					)}
				</ContextMenuContent>
			</ContextMenu>

			{entries ? (
				<p className="text-muted-foreground text-xs">
					{entries.length} item{entries.length === 1 ? "" : "s"} ·{" "}
					{formatBytes(totalSize)} in files · right-click for more actions
				</p>
			) : null}

			<FileDialogs
				dir={dir}
				onClose={closeDialog}
				onCreatedFile={onOpenFile}
				onDeleted={onDeleted}
				serverId={server.id}
				state={dialog}
			/>
			<UploadQueue
				items={uploads.items}
				onClear={uploads.clearFinished}
				onDismiss={uploads.dismiss}
				onRetry={uploads.retry}
				onRetryFailed={uploads.retryFailed}
			/>
		</div>
	);
}

/** Files tab: browser or editor depending on the `edit` search param. */
export function FileManager() {
	const { server, basePath } = usePanel();
	const router = useRouter();
	const searchParams = useSearchParams();
	const base = `${basePath}/files`;
	const dir = normalizePath(searchParams.get("path") ?? "");
	const editParam = searchParams.get("edit");
	const editPath = editParam ? normalizePath(editParam) : null;
	const line = parseLineParam(searchParams.get("line"));

	const parentListing = useQuery({
		enabled: editPath !== null,
		queryFn: () => api.files.list(server.id, dirname(editPath ?? "")),
		queryKey: panelKeys.files(server.id, dirname(editPath ?? "")),
	});

	const openFile = useCallback(
		(path: string) =>
			router.push(
				filesHref(base, { edit: path, path: dirname(path) }) as Route,
				{
					scroll: false,
				}
			),
		[base, router]
	);
	// FileManager stays mounted while `?edit` toggles, so the last search
	// survives opening a result and comes back when the editor closes.
	const [lastSearch, setLastSearch] =
		useState<RememberedFileSearch<FileSearchState> | null>(null);
	const onSearchChange = useCallback(
		(state: FileSearchState) => setLastSearch(rememberFileSearch(dir, state)),
		[dir]
	);
	const closeEditor = useCallback(
		() =>
			router.push(
				filesHref(base, {
					path: editorReturnDir(lastSearch, editPath, dir),
				}) as Route,
				{ scroll: false }
			),
		[base, dir, editPath, lastSearch, router]
	);

	if (editPath) {
		const entry = parentListing.data?.entries.find((e) => e.path === editPath);
		return (
			<FileEditor
				entry={entry}
				key={editPath}
				line={line}
				onClose={closeEditor}
				path={editPath}
				serverId={server.id}
			/>
		);
	}
	return (
		<FileBrowser
			base={base}
			dir={dir}
			initialSearch={restoredFileSearch(lastSearch, dir, EMPTY_FILE_SEARCH)}
			onOpenFile={openFile}
			onSearchChange={onSearchChange}
		/>
	);
}
