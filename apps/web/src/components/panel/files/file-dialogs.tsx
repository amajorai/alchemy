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
import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@alchemy/ui/components/dialog";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Loader2 } from "lucide-react";
import { type ReactNode, useCallback, useId, useState } from "react";

import { api } from "@/lib/api";
import {
	basename,
	dirname,
	flagsToMode,
	isValidMode,
	joinPath,
	modeToFlags,
	modeToString,
	normalizePath,
	stripArchiveExtension,
	validateFileName,
} from "@/lib/panel/paths";

import { useFileOps } from "./use-file-ops";

export type FileDialogState =
	| { kind: "rename"; entry: FileEntry }
	| { kind: "move" | "copy" | "compress" | "delete"; paths: string[] }
	| { kind: "extract" | "chmod"; entry: FileEntry }
	| { kind: "new-file" | "new-folder" | "pull" };

interface DialogProps {
	dir: string;
	onClose: () => void;
	serverId: string;
}

function DialogShell({
	title,
	description,
	children,
	submitLabel,
	submitting,
	disabled,
	onSubmit,
	onClose,
	destructive,
}: {
	title: string;
	description?: ReactNode;
	children: ReactNode;
	submitLabel: string;
	submitting: boolean;
	disabled?: boolean;
	onSubmit: () => void;
	onClose: () => void;
	destructive?: boolean;
}) {
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!(open || submitting)) {
				onClose();
			}
		},
		[onClose, submitting]
	);
	const handleSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (!(disabled || submitting)) {
				onSubmit();
			}
		},
		[disabled, onSubmit, submitting]
	);
	return (
		<Dialog onOpenChange={onOpenChange} open>
			<DialogContent className="sm:max-w-md">
				<form className="grid gap-4" onSubmit={handleSubmit}>
					<DialogHeader>
						<DialogTitle>{title}</DialogTitle>
						{description ? (
							<DialogDescription>{description}</DialogDescription>
						) : null}
					</DialogHeader>
					{children}
					<DialogFooter>
						<DialogClose
							disabled={submitting}
							render={<Button type="button" variant="outline" />}
						>
							Cancel
						</DialogClose>
						<Button
							disabled={disabled || submitting}
							type="submit"
							variant={destructive ? "destructive" : "default"}
						>
							{submitting ? <Loader2 className="animate-spin" /> : null}
							{submitLabel}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function Field({
	label,
	error,
	hint,
	children,
	id,
}: {
	label: string;
	error?: string | null;
	hint?: ReactNode;
	children: ReactNode;
	id: string;
}) {
	return (
		<div className="grid gap-1.5">
			<Label htmlFor={id}>{label}</Label>
			{children}
			{error ? <p className="text-destructive text-xs">{error}</p> : null}
			{!error && hint ? (
				<p className="text-muted-foreground text-xs">{hint}</p>
			) : null}
		</div>
	);
}

function useSubmit(action: () => Promise<boolean>, onClose: () => void) {
	const [submitting, setSubmitting] = useState(false);
	const submit = useCallback(async () => {
		setSubmitting(true);
		const ok = await action();
		setSubmitting(false);
		if (ok) {
			onClose();
		}
	}, [action, onClose]);
	return { submit, submitting };
}

function useTextInput(initial: string) {
	const [value, setValue] = useState(initial);
	const onChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setValue(event.target.value),
		[]
	);
	return { onChange, setValue, value };
}

/** Select the base name (without extension) when the input is focused. */
function selectBaseName(event: React.FocusEvent<HTMLInputElement>) {
	const el = event.currentTarget;
	const dot = el.value.lastIndexOf(".");
	el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
}

function RenameDialog({
	entry,
	serverId,
	onClose,
}: DialogProps & { entry: FileEntry }) {
	const id = useId();
	const name = useTextInput(entry.name);
	const { run } = useFileOps(serverId);
	const error = validateFileName(name.value);
	const parent = dirname(entry.path);
	const action = useCallback(
		() =>
			run(
				() =>
					api.files.rename(
						serverId,
						entry.path,
						joinPath(parent, name.value.trim())
					),
				{
					dirs: [parent],
					error: "Rename failed",
					success: `Renamed to ${name.value.trim()}`,
				}
			),
		[entry.path, name.value, parent, run, serverId]
	);
	const { submit, submitting } = useSubmit(action, onClose);
	return (
		<DialogShell
			disabled={Boolean(error) || name.value.trim() === entry.name}
			onClose={onClose}
			onSubmit={submit}
			submitLabel="Rename"
			submitting={submitting}
			title={`Rename ${entry.type === "directory" ? "folder" : "file"}`}
		>
			<Field error={name.value ? error : null} id={id} label="New name">
				<Input
					aria-invalid={name.value && error ? true : undefined}
					autoComplete="off"
					autoFocus
					id={id}
					onChange={name.onChange}
					onFocus={selectBaseName}
					spellCheck={false}
					value={name.value}
				/>
			</Field>
		</DialogShell>
	);
}

function MoveCopyDialog({
	kind,
	paths,
	dir,
	serverId,
	onClose,
}: DialogProps & { kind: "move" | "copy"; paths: string[] }) {
	const id = useId();
	const target = useTextInput(dir ? `/${dir}` : "/");
	const { run } = useFileOps(serverId);
	const destination = normalizePath(target.value);
	const sameDir = paths.every((p) => dirname(p) === destination);
	const intoSelf = paths.some(
		(p) => destination === p || destination.startsWith(`${p}/`)
	);
	let error: string | null = null;
	if (intoSelf) {
		error = "Can't move a folder into itself";
	} else if (sameDir && kind === "move") {
		error = "Already in this folder";
	}
	const verb = kind === "move" ? "Move" : "Copy";
	const action = useCallback(
		() =>
			run(
				async () => {
					for (const path of paths) {
						let to = joinPath(destination, basename(path));
						if (kind === "copy" && to === path) {
							to = joinPath(destination, `copy of ${basename(path)}`);
						}
						// Sequential on purpose: keeps agent load predictable and errors attributable.
						// biome-ignore lint/performance/noAwaitInLoops: sequential file operations
						await (kind === "move"
							? api.files.rename(serverId, path, to)
							: api.files.copy(serverId, path, to));
					}
				},
				{
					dirs: [dir, destination, ...paths.map(dirname)],
					error: `${verb} failed`,
					success: `${verb === "Move" ? "Moved" : "Copied"} ${paths.length} item${paths.length === 1 ? "" : "s"} to /${destination}`,
				}
			),
		[destination, dir, kind, paths, run, serverId, verb]
	);
	const { submit, submitting } = useSubmit(action, onClose);
	return (
		<DialogShell
			description={`${verb} ${paths.length} item${paths.length === 1 ? "" : "s"} to another folder. Missing folders are created.`}
			disabled={Boolean(error)}
			onClose={onClose}
			onSubmit={submit}
			submitLabel={verb}
			submitting={submitting}
			title={`${verb} to…`}
		>
			<Field
				error={error}
				hint="Path relative to the server's data folder, e.g. /plugins"
				id={id}
				label="Destination folder"
			>
				<Input
					autoFocus
					className="font-mono"
					id={id}
					onChange={target.onChange}
					value={target.value}
				/>
			</Field>
		</DialogShell>
	);
}

const ARCHIVE_FORMATS = [
	{ label: ".tar.gz", value: "tar.gz" },
	{ label: ".zip", value: "zip" },
] as const;
type ArchiveFormat = (typeof ARCHIVE_FORMATS)[number]["value"];

function CompressDialog({
	paths,
	dir,
	serverId,
	onClose,
}: DialogProps & { paths: string[] }) {
	const id = useId();
	const defaultName =
		paths.length === 1 ? basename(paths[0] ?? "archive") : "archive";
	const name = useTextInput(defaultName);
	const [format, setFormat] = useState<ArchiveFormat>("tar.gz");
	const onFormatChange = useCallback((value: ArchiveFormat | null) => {
		if (value) {
			setFormat(value);
		}
	}, []);
	const { run } = useFileOps(serverId);
	const fileName = `${name.value.trim()}.${format}`;
	const error = validateFileName(fileName);
	const action = useCallback(
		() =>
			run(() => api.files.compress(serverId, paths, joinPath(dir, fileName)), {
				dirs: [dir],
				error: "Compress failed",
				success: `Created ${fileName}`,
			}),
		[dir, fileName, paths, run, serverId]
	);
	const { submit, submitting } = useSubmit(action, onClose);
	return (
		<DialogShell
			description={`Archive ${paths.length} item${paths.length === 1 ? "" : "s"} into this folder.`}
			disabled={Boolean(error) || !name.value.trim()}
			onClose={onClose}
			onSubmit={submit}
			submitLabel="Compress"
			submitting={submitting}
			title="Compress"
		>
			<Field
				error={name.value.trim() ? error : null}
				id={id}
				label="Archive name"
			>
				<div className="flex gap-2">
					<Input
						autoFocus
						className="flex-1"
						id={id}
						onChange={name.onChange}
						value={name.value}
					/>
					<Select
						items={ARCHIVE_FORMATS}
						onValueChange={onFormatChange}
						value={format}
					>
						<SelectTrigger aria-label="Archive format" className="w-28">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{ARCHIVE_FORMATS.map((f) => (
								<SelectItem key={f.value} value={f.value}>
									{f.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			</Field>
		</DialogShell>
	);
}

function ExtractDialog({
	entry,
	serverId,
	onClose,
}: DialogProps & { entry: FileEntry }) {
	const id = useId();
	const parent = dirname(entry.path);
	const target = useTextInput(
		`/${joinPath(parent, stripArchiveExtension(entry.name))}`
	);
	const { run } = useFileOps(serverId);
	const destination = normalizePath(target.value);
	const action = useCallback(
		() =>
			run(() => api.files.extract(serverId, entry.path, destination), {
				dirs: [parent, destination, dirname(destination)],
				error: "Extract failed",
				success: `Extracted ${entry.name}`,
			}),
		[destination, entry.name, entry.path, parent, run, serverId]
	);
	const { submit, submitting } = useSubmit(action, onClose);
	return (
		<DialogShell
			description={`Unpack ${entry.name}. Existing files with the same names are overwritten.`}
			onClose={onClose}
			onSubmit={submit}
			submitLabel="Extract"
			submitting={submitting}
			title="Extract archive"
		>
			<Field
				hint="Use / to extract into the data root."
				id={id}
				label="Extract into"
			>
				<Input
					autoFocus
					className="font-mono"
					id={id}
					onChange={target.onChange}
					value={target.value}
				/>
			</Field>
		</DialogShell>
	);
}

const MODE_CLASSES = ["Owner", "Group", "Others"] as const;
const MODE_BITS = ["Read", "Write", "Execute"] as const;

function ModeCheckbox({
	row,
	col,
	checked,
	onToggle,
}: {
	row: number;
	col: number;
	checked: boolean;
	onToggle: (row: number, col: number, checked: boolean) => void;
}) {
	const onCheckedChange = useCallback(
		(value: boolean) => onToggle(row, col, value),
		[col, onToggle, row]
	);
	return (
		<Checkbox
			aria-label={`${MODE_CLASSES[row]} ${MODE_BITS[col]}`}
			checked={checked}
			onCheckedChange={onCheckedChange}
		/>
	);
}

function ChmodDialog({
	entry,
	serverId,
	onClose,
}: DialogProps & { entry: FileEntry }) {
	const id = useId();
	const mode = useTextInput(entry.mode.slice(-3));
	const { run } = useFileOps(serverId);
	const valid = isValidMode(mode.value);
	const flags = modeToFlags(valid ? mode.value : "000");
	const onToggle = useCallback(
		(row: number, col: number, checked: boolean) => {
			const next = modeToFlags(isValidMode(mode.value) ? mode.value : "000");
			const target = next[row];
			if (target) {
				target[col] = checked;
			}
			mode.setValue(flagsToMode(next));
		},
		[mode]
	);
	const action = useCallback(
		() =>
			run(() => api.files.chmod(serverId, entry.path, mode.value), {
				dirs: [dirname(entry.path)],
				error: "Permission change failed",
				success: `Permissions set to ${mode.value}`,
			}),
		[entry.path, mode.value, run, serverId]
	);
	const { submit, submitting } = useSubmit(action, onClose);
	return (
		<DialogShell
			description={entry.name}
			disabled={!valid}
			onClose={onClose}
			onSubmit={submit}
			submitLabel="Apply"
			submitting={submitting}
			title="Change permissions"
		>
			<div className="grid grid-cols-[auto_repeat(3,1fr)] items-center gap-x-4 gap-y-2 text-xs">
				<span />
				{MODE_BITS.map((bit) => (
					<span className="text-center text-muted-foreground" key={bit}>
						{bit}
					</span>
				))}
				{MODE_CLASSES.map((cls, row) => (
					<div className="contents" key={cls}>
						<span className="font-medium">{cls}</span>
						{MODE_BITS.map((bit, col) => (
							<div className="flex justify-center" key={bit}>
								<ModeCheckbox
									checked={flags[row]?.[col] ?? false}
									col={col}
									onToggle={onToggle}
									row={row}
								/>
							</div>
						))}
					</div>
				))}
			</div>
			<Field
				error={valid ? null : "Use 3 or 4 octal digits, e.g. 644"}
				hint={valid ? modeToString(mode.value) : undefined}
				id={id}
				label="Octal mode"
			>
				<Input
					className="w-24 font-mono"
					id={id}
					inputMode="numeric"
					maxLength={4}
					onChange={mode.onChange}
					value={mode.value}
				/>
			</Field>
		</DialogShell>
	);
}

function NewEntryDialog({
	kind,
	dir,
	serverId,
	onClose,
	onCreatedFile,
}: DialogProps & {
	kind: "new-file" | "new-folder";
	onCreatedFile: (path: string) => void;
}) {
	const id = useId();
	const name = useTextInput("");
	const { run } = useFileOps(serverId);
	const error = validateFileName(name.value);
	const isFile = kind === "new-file";
	const action = useCallback(async () => {
		const path = joinPath(dir, name.value.trim());
		const ok = await run(
			() =>
				isFile
					? api.files.write(serverId, path, "")
					: api.files.mkdir(serverId, path),
			{
				dirs: [dir],
				error: isFile ? "Could not create file" : "Could not create folder",
				success: isFile ? undefined : `Created ${name.value.trim()}`,
			}
		);
		if (ok && isFile) {
			onCreatedFile(path);
		}
		return ok;
	}, [dir, isFile, name.value, onCreatedFile, run, serverId]);
	const { submit, submitting } = useSubmit(action, onClose);
	return (
		<DialogShell
			description={`In /${dir}`}
			disabled={Boolean(error)}
			onClose={onClose}
			onSubmit={submit}
			submitLabel="Create"
			submitting={submitting}
			title={isFile ? "New file" : "New folder"}
		>
			<Field error={name.value ? error : null} id={id} label="Name">
				<Input
					aria-invalid={name.value && error ? true : undefined}
					autoComplete="off"
					autoFocus
					id={id}
					onChange={name.onChange}
					placeholder={isFile ? "config.yml" : "plugins"}
					spellCheck={false}
					value={name.value}
				/>
			</Field>
		</DialogShell>
	);
}

function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

function PullDialog({ dir, serverId, onClose }: DialogProps) {
	const urlId = useId();
	const nameId = useId();
	const url = useTextInput("");
	const name = useTextInput("");
	const { run } = useFileOps(serverId);
	const urlValid = isHttpUrl(url.value.trim());
	const nameError = name.value.trim() ? validateFileName(name.value) : null;
	const action = useCallback(
		() =>
			run(
				() =>
					api.files.pull(
						serverId,
						url.value.trim(),
						// A directory target makes the agent derive the file name from the URL.
						name.value.trim() ? joinPath(dir, name.value.trim()) : dir
					),
				{
					dirs: [dir],
					error: "Download failed",
					success: "Download finished on the server",
				}
			),
		[dir, name.value, run, serverId, url.value]
	);
	const { submit, submitting } = useSubmit(action, onClose);
	return (
		<DialogShell
			description="The server downloads the file directly — much faster than uploading big mods, maps or modpacks from your computer."
			disabled={!urlValid || Boolean(nameError)}
			onClose={onClose}
			onSubmit={submit}
			submitLabel={submitting ? "Downloading…" : "Download"}
			submitting={submitting}
			title="Pull from URL"
		>
			<Field
				error={url.value && !urlValid ? "Enter an http(s) URL" : null}
				id={urlId}
				label="URL"
			>
				<Input
					autoFocus
					id={urlId}
					onChange={url.onChange}
					placeholder="https://example.com/plugin.jar"
					type="url"
					value={url.value}
				/>
			</Field>
			<Field
				error={nameError}
				hint={`Saved into /${dir}. Leave empty to use the name from the URL.`}
				id={nameId}
				label="File name (optional)"
			>
				<Input id={nameId} onChange={name.onChange} value={name.value} />
			</Field>
		</DialogShell>
	);
}

function DeleteDialog({
	paths,
	dir,
	serverId,
	onClose,
	onDeleted,
}: DialogProps & { paths: string[]; onDeleted: (paths: string[]) => void }) {
	const { run } = useFileOps(serverId);
	const [submitting, setSubmitting] = useState(false);
	const onConfirm = useCallback(async () => {
		setSubmitting(true);
		const ok = await run(() => api.files.delete(serverId, paths), {
			dirs: [dir, ...paths.map(dirname)],
			error: "Delete failed",
			success: `Deleted ${paths.length} item${paths.length === 1 ? "" : "s"}`,
		});
		setSubmitting(false);
		if (ok) {
			onDeleted(paths);
			onClose();
		}
	}, [dir, onClose, onDeleted, paths, run, serverId]);
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!(open || submitting)) {
				onClose();
			}
		},
		[onClose, submitting]
	);
	const preview = paths.slice(0, 5);
	return (
		<AlertDialog onOpenChange={onOpenChange} open>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>
						Delete{" "}
						{paths.length === 1
							? basename(paths[0] ?? "")
							: `${paths.length} items`}
						?
					</AlertDialogTitle>
					<AlertDialogDescription>
						This permanently deletes the selected files and folders (including
						everything inside folders). Make a backup first if unsure.
					</AlertDialogDescription>
				</AlertDialogHeader>
				{paths.length > 1 ? (
					<ul className="max-h-32 overflow-auto font-mono text-muted-foreground text-xs">
						{preview.map((p) => (
							<li className="truncate" key={p}>
								/{p}
							</li>
						))}
						{paths.length > preview.length ? (
							<li>…and {paths.length - preview.length} more</li>
						) : null}
					</ul>
				) : null}
				<AlertDialogFooter>
					<AlertDialogCancel disabled={submitting}>Cancel</AlertDialogCancel>
					<AlertDialogAction
						disabled={submitting}
						onClick={onConfirm}
						variant="destructive"
					>
						{submitting ? <Loader2 className="animate-spin" /> : null}
						Delete
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}

/** Renders the active file-manager dialog. */
export function FileDialogs({
	state,
	dir,
	serverId,
	onClose,
	onCreatedFile,
	onDeleted,
}: {
	state: FileDialogState | null;
	dir: string;
	serverId: string;
	onClose: () => void;
	onCreatedFile: (path: string) => void;
	onDeleted: (paths: string[]) => void;
}) {
	if (!state) {
		return null;
	}
	const common = { dir, onClose, serverId };
	switch (state.kind) {
		case "rename":
			return <RenameDialog {...common} entry={state.entry} />;
		case "move":
		case "copy":
			return (
				<MoveCopyDialog {...common} kind={state.kind} paths={state.paths} />
			);
		case "compress":
			return <CompressDialog {...common} paths={state.paths} />;
		case "extract":
			return <ExtractDialog {...common} entry={state.entry} />;
		case "chmod":
			return <ChmodDialog {...common} entry={state.entry} />;
		case "new-file":
		case "new-folder":
			return (
				<NewEntryDialog
					{...common}
					kind={state.kind}
					onCreatedFile={onCreatedFile}
				/>
			);
		case "pull":
			return <PullDialog {...common} />;
		case "delete":
			return (
				<DeleteDialog {...common} onDeleted={onDeleted} paths={state.paths} />
			);
		default:
			return null;
	}
}
