"use client";

import type { FileEntry } from "@alchemy/shared/protocol";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import type { BeforeMount, OnMount } from "@monaco-editor/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	Download,
	FileQuestion,
	FileWarning,
	Loader2,
	Save,
	WrapText,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { editorLine } from "@/lib/panel/file-search";
import { formatBytes } from "@/lib/panel/format";
import { basename, dirname, languageForPath } from "@/lib/panel/paths";
import { panelKeys } from "@/lib/panel/queries";

import { useUnsavedChangesGuard } from "../navigation-guard";
import { usePanel } from "../panel-context";

/** Whole-line highlight of an "open at line" target (packages/ui globals.css). */
const TARGET_LINE_CLASS = "alchemy-target-line";
/** How long the target line stays highlighted if the caret doesn't move. */
const TARGET_LINE_CUE_MS = 2500;

/** Pure-black dark theme (vs-dark base) and a clean white light theme. */
const defineEditorThemes: BeforeMount = (monaco) => {
	monaco.editor.defineTheme("alchemy-dark", {
		base: "vs-dark",
		colors: {
			"editor.background": "#000000",
			"editor.lineHighlightBackground": "#0a0a0a",
			"editor.lineHighlightBorder": "#00000000",
			"editor.selectionBackground": "#ffffff33",
			"editorCursor.foreground": "#ffffff",
			"editorGutter.background": "#000000",
			"editorLineNumber.activeForeground": "#e5e5e5",
			"editorLineNumber.foreground": "#525252",
			"editorWidget.background": "#0a0a0a",
			"editorWidget.border": "#262626",
			"scrollbarSlider.background": "#ffffff14",
			"scrollbarSlider.hoverBackground": "#ffffff24",
		},
		inherit: true,
		rules: [],
	});
	monaco.editor.defineTheme("alchemy-light", {
		base: "vs",
		colors: {
			"editor.background": "#ffffff",
			"editor.lineHighlightBackground": "#fafafa",
			"editor.lineHighlightBorder": "#00000000",
		},
		inherit: true,
		rules: [],
	});
};

const MonacoEditor = dynamic(() => import("@monaco-editor/react"), {
	loading: () => <Skeleton className="h-full w-full rounded-none" />,
	ssr: false,
});

const UNSUPPORTED_CODES = new Set([
	"too_large",
	"unsupported",
	"invalid_params",
]);

function downloadFile(serverId: string, path: string) {
	const a = document.createElement("a");
	a.href = api.files.downloadUrl(serverId, path);
	a.rel = "noopener";
	a.click();
}

function EditorFrame({
	path,
	onBack,
	actions,
	children,
	meta,
}: {
	path: string;
	onBack: () => void;
	actions?: React.ReactNode;
	children: React.ReactNode;
	meta?: React.ReactNode;
}) {
	return (
		<div className="flex flex-col rounded-xl border">
			<div className="flex flex-wrap items-center gap-2 border-b px-2 py-2">
				<Button
					aria-label="Back to files"
					onClick={onBack}
					size="icon-sm"
					variant="ghost"
				>
					<ArrowLeft />
				</Button>
				<div className="min-w-0 flex-1">
					<div className="truncate font-medium text-sm">{basename(path)}</div>
					<div className="truncate font-mono text-muted-foreground text-xs">
						/{path}
					</div>
				</div>
				{meta}
				<div className="flex items-center gap-1">{actions}</div>
			</div>
			{children}
		</div>
	);
}

function FallbackView({
	icon,
	title,
	description,
	action,
}: {
	icon: React.ReactNode;
	title: string;
	description: string;
	action?: React.ReactNode;
}) {
	return (
		<div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
			<div className="flex size-12 items-center justify-center rounded-lg border text-muted-foreground">
				{icon}
			</div>
			<h3 className="font-medium">{title}</h3>
			<p className="max-w-md text-muted-foreground text-sm">{description}</p>
			{action}
		</div>
	);
}

/** The editing surface once content is loaded. */
function TextEditor({
	serverId,
	path,
	initial,
	line,
	onClose,
}: {
	serverId: string;
	path: string;
	initial: string;
	/** 1-based line to reveal and put the cursor on (v7 P7 search results). */
	line: number | null;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const { resolvedTheme } = useTheme();
	const { can } = usePanel();
	const canWrite = can("files.write");
	const [original, setOriginal] = useState(initial);
	const [content, setContent] = useState(initial);
	const [saving, setSaving] = useState(false);
	const [wrap, setWrap] = useState(false);
	const [confirmClose, setConfirmClose] = useState(false);

	const dirty = canWrite && content !== original;
	// Tab switches, breadcrumbs and back/forward ask before discarding (F7e).
	useUnsavedChangesGuard(`file-editor:${path}`, dirty, basename(path));

	const save = useCallback(async () => {
		if (saving || !canWrite) {
			return;
		}
		setSaving(true);
		const snapshot = content;
		try {
			await api.files.write(serverId, path, snapshot);
			setOriginal(snapshot);
			queryClient.setQueryData(panelKeys.fileContent(serverId, path), {
				content: snapshot,
				size: new Blob([snapshot]).size,
			});
			queryClient.invalidateQueries({
				queryKey: panelKeys.files(serverId, dirname(path)),
			});
			toast.success(`Saved ${basename(path)}`);
		} catch (saveError) {
			toast.error(`Save failed: ${errorMessage(saveError)}`);
		} finally {
			setSaving(false);
		}
	}, [canWrite, content, path, queryClient, saving, serverId]);

	const saveRef = useRef(save);
	useEffect(() => {
		saveRef.current = save;
	}, [save]);

	// Warn before leaving the page with unsaved edits.
	useEffect(() => {
		if (!dirty) {
			return;
		}
		const onBeforeUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
		};
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, [dirty]);

	// Ctrl/Cmd+S anywhere on the page while the editor is open.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
				event.preventDefault();
				saveRef.current();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const onMount = useCallback<OnMount>(
		(editor, monaco) => {
			// KeyMod flags and KeyCodes occupy disjoint bits, so + is equivalent to |.
			editor.addCommand(monaco.KeyMod.CtrlCmd + monaco.KeyCode.KeyS, () => {
				saveRef.current();
			});
			const target = editorLine(line, editor.getModel()?.getLineCount() ?? 0);
			if (target !== null) {
				// A caret, not a selection: typing must not replace the line.
				editor.revealLineInCenter(target);
				editor.setPosition({ column: 1, lineNumber: target });
				const cue = editor.createDecorationsCollection([
					{
						options: { className: TARGET_LINE_CLASS, isWholeLine: true },
						range: {
							endColumn: 1,
							endLineNumber: target,
							startColumn: 1,
							startLineNumber: target,
						},
					},
				]);
				const timer = window.setTimeout(() => cue.clear(), TARGET_LINE_CUE_MS);
				const moved = editor.onDidChangeCursorPosition(() => {
					window.clearTimeout(timer);
					cue.clear();
					moved.dispose();
				});
			}
			editor.focus();
		},
		[line]
	);

	const onChange = useCallback((value: string | undefined) => {
		setContent(value ?? "");
	}, []);

	const requestClose = useCallback(() => {
		if (dirty) {
			setConfirmClose(true);
		} else {
			onClose();
		}
	}, [dirty, onClose]);
	const onConfirmOpenChange = useCallback(
		(open: boolean) => setConfirmClose(open),
		[]
	);
	const discard = useCallback(() => {
		setConfirmClose(false);
		onClose();
	}, [onClose]);
	const toggleWrap = useCallback(() => setWrap((w) => !w), []);
	const onDownload = useCallback(
		() => downloadFile(serverId, path),
		[path, serverId]
	);
	const onSaveClick = useCallback(() => {
		save();
	}, [save]);
	const language = languageForPath(path);

	return (
		<EditorFrame
			actions={
				<>
					<Button
						aria-pressed={wrap}
						onClick={toggleWrap}
						size="icon-sm"
						title="Toggle word wrap"
						variant={wrap ? "secondary" : "ghost"}
					>
						<WrapText />
					</Button>
					<Button
						onClick={onDownload}
						size="icon-sm"
						title="Download"
						variant="ghost"
					>
						<Download />
					</Button>
					{canWrite ? (
						<Button disabled={!dirty || saving} onClick={onSaveClick} size="sm">
							{saving ? <Loader2 className="animate-spin" /> : <Save />}
							Save
							<kbd className="ml-1 hidden text-[10px] opacity-70 sm:inline">
								⌘S
							</kbd>
						</Button>
					) : null}
				</>
			}
			meta={
				<div className="flex items-center gap-2">
					<Badge variant="outline">{language}</Badge>
					{canWrite ? null : <Badge variant="outline">read-only</Badge>}
					{dirty ? <Badge variant="secondary">Unsaved</Badge> : null}
				</div>
			}
			onBack={requestClose}
			path={path}
		>
			<div className="h-[65vh] min-h-80">
				{/* Uncontrolled: a controlled `value` lags fast typing and the wrapper
				    then overwrites the model, dropping keystrokes. */}
				<MonacoEditor
					beforeMount={defineEditorThemes}
					defaultValue={initial}
					language={language}
					onChange={onChange}
					onMount={onMount}
					options={{
						fontSize: 13,
						minimap: { enabled: false },
						readOnly: !canWrite,
						scrollBeyondLastLine: false,
						tabSize: 2,
						wordWrap: wrap ? "on" : "off",
					}}
					path={`${serverId}/${path}`}
					theme={resolvedTheme === "light" ? "alchemy-light" : "alchemy-dark"}
				/>
			</div>
			<AlertDialog onOpenChange={onConfirmOpenChange} open={confirmClose}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
						<AlertDialogDescription>
							Your edits to {basename(path)} haven't been saved.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Keep editing</AlertDialogCancel>
						<AlertDialogAction onClick={discard} variant="destructive">
							Discard
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</EditorFrame>
	);
}

type EditorView =
	| "directory"
	| "unsupported"
	| "not-found"
	| "error"
	| "loading"
	| "ready";

function classify(
	entry: FileEntry | undefined,
	error: unknown,
	ready: boolean
): EditorView {
	if (entry?.type === "directory") {
		return "directory";
	}
	if (entry !== undefined && !entry.editable) {
		return "unsupported";
	}
	if (ready) {
		return "ready";
	}
	if (error instanceof ApiRequestError) {
		if (error.status === 404 || error.code === "not_found") {
			return "not-found";
		}
		if (
			UNSUPPORTED_CODES.has(error.code) ||
			error.status === 413 ||
			error.status === 415
		) {
			return "unsupported";
		}
	}
	return error ? "error" : "loading";
}

/** Monaco-based text editor with save, Ctrl/Cmd+S and an unsaved-changes guard; falls back to download for binary files. */
export function FileEditor({
	serverId,
	path,
	entry,
	line = null,
	onClose,
}: {
	serverId: string;
	path: string;
	/** Directory listing entry when known (used for editability and size). */
	entry: FileEntry | undefined;
	/** Line to reveal once loaded (`?line=`). */
	line?: number | null;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const { can } = usePanel();
	const readable =
		entry === undefined || (entry.editable && entry.type !== "directory");
	const query = useQuery({
		enabled: readable,
		gcTime: 0,
		queryFn: () => api.files.read(serverId, path),
		queryKey: panelKeys.fileContent(serverId, path),
		refetchOnWindowFocus: false,
		retry: false,
		// Content is loaded once per open; edits are never clobbered by refetches.
		staleTime: Number.POSITIVE_INFINITY,
	});
	const [creating, setCreating] = useState(false);
	const onDownload = useCallback(
		() => downloadFile(serverId, path),
		[path, serverId]
	);

	const createFile = useCallback(async () => {
		setCreating(true);
		try {
			await api.files.write(serverId, path, "");
			queryClient.setQueryData(panelKeys.fileContent(serverId, path), {
				content: "",
				size: 0,
			});
			queryClient.invalidateQueries({
				queryKey: panelKeys.files(serverId, dirname(path)),
			});
		} catch (createError) {
			toast.error(`Could not create file: ${errorMessage(createError)}`);
		} finally {
			setCreating(false);
		}
	}, [path, queryClient, serverId]);

	const view = classify(entry, query.error, query.data !== undefined);
	if (view === "ready" && query.data) {
		return (
			<TextEditor
				initial={query.data.content}
				key={path}
				line={line}
				onClose={onClose}
				path={path}
				serverId={serverId}
			/>
		);
	}

	const downloadButton = (
		<Button onClick={onDownload} size="sm" variant="outline">
			<Download /> Download
		</Button>
	);
	let body: React.ReactNode;
	switch (view) {
		case "directory":
			body = (
				<FallbackView
					description="Folders can't be opened in the editor."
					icon={<FileWarning className="size-5" />}
					title="This is a folder"
				/>
			);
			break;
		case "unsupported":
			body = (
				<FallbackView
					action={downloadButton}
					description={`This file${entry ? ` (${formatBytes(entry.size)})` : ""} is binary or too large to edit in the browser. Download it to inspect it locally.`}
					icon={<FileWarning className="size-5" />}
					title="Read-only file"
				/>
			);
			break;
		case "not-found":
			body = (
				<FallbackView
					action={
						can("files.write") ? (
							<Button disabled={creating} onClick={createFile} size="sm">
								{creating ? <Loader2 className="animate-spin" /> : null}
								Create empty file
							</Button>
						) : undefined
					}
					description="It may not have been generated yet — most games create their config files on first start."
					icon={<FileQuestion className="size-5" />}
					title="File doesn't exist yet"
				/>
			);
			break;
		case "error":
			body = (
				<FallbackView
					action={downloadButton}
					description={errorMessage(query.error)}
					icon={<FileWarning className="size-5" />}
					title="Couldn't open file"
				/>
			);
			break;
		default:
			body = <Skeleton className="h-[65vh] min-h-80 w-full rounded-none" />;
	}
	return (
		<EditorFrame onBack={onClose} path={path}>
			{body}
		</EditorFrame>
	);
}
