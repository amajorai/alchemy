"use client";

import { Button } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import {
	CheckCircle2,
	ChevronDown,
	Loader2,
	RotateCcw,
	Upload,
	X,
	XCircle,
} from "lucide-react";
import { useCallback, useState } from "react";

import { formatBytes } from "@/lib/panel/format";
import type { UploadItem } from "@/lib/panel/use-uploads";

function UploadRow({
	item,
	onRetry,
	onDismiss,
}: {
	item: UploadItem;
	onRetry: (id: string) => void;
	onDismiss: (id: string) => void;
}) {
	const retry = useCallback(() => onRetry(item.id), [item.id, onRetry]);
	const dismiss = useCallback(() => onDismiss(item.id), [item.id, onDismiss]);
	const percent = Math.round(item.progress * 100);
	return (
		<li className="space-y-1 px-3 py-2">
			<div className="flex items-center gap-2 text-xs">
				{item.status === "done" ? (
					<CheckCircle2 className="size-3.5 shrink-0 text-foreground" />
				) : null}
				{item.status === "error" ? (
					<XCircle className="size-3.5 shrink-0 text-destructive" />
				) : null}
				{item.status === "uploading" ? (
					<Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
				) : null}
				{item.status === "queued" ? (
					<Upload className="size-3.5 shrink-0 text-muted-foreground" />
				) : null}
				<span className="min-w-0 flex-1 truncate font-mono" title={item.label}>
					{item.label}
				</span>
				<span className="shrink-0 text-muted-foreground tabular-nums">
					{item.status === "uploading" ? `${percent}%` : formatBytes(item.size)}
				</span>
				{item.status === "error" ? (
					<Button
						aria-label="Retry upload"
						onClick={retry}
						size="icon-xs"
						variant="ghost"
					>
						<RotateCcw />
					</Button>
				) : null}
				{item.status === "uploading" ? null : (
					<Button
						aria-label="Dismiss"
						onClick={dismiss}
						size="icon-xs"
						variant="ghost"
					>
						<X />
					</Button>
				)}
			</div>
			{item.status === "uploading" || item.status === "queued" ? (
				<div className="h-0.5 w-full overflow-hidden bg-foreground/10">
					<div
						className="h-full bg-foreground transition-[width]"
						style={{ width: `${percent}%` }}
					/>
				</div>
			) : null}
			{item.error ? (
				<p className="text-destructive text-xs">{item.error}</p>
			) : null}
		</li>
	);
}

/** Floating upload queue with per-file progress. */
export function UploadQueue({
	items,
	onRetry,
	onRetryFailed,
	onDismiss,
	onClear,
}: {
	items: UploadItem[];
	onRetry: (id: string) => void;
	onRetryFailed: () => void;
	onDismiss: (id: string) => void;
	onClear: () => void;
}) {
	const [collapsed, setCollapsed] = useState(false);
	const toggle = useCallback(() => setCollapsed((c) => !c), []);
	// Publish the queue's height so toasts can sit above it on narrow screens
	// (see --toast-offset-bottom in index.css).
	const measureRef = useCallback((node: HTMLElement | null) => {
		if (!node) {
			return;
		}
		const root = document.documentElement;
		const observer = new ResizeObserver(() => {
			root.style.setProperty("--upload-queue-height", `${node.offsetHeight}px`);
		});
		observer.observe(node);
		return () => {
			observer.disconnect();
			root.style.removeProperty("--upload-queue-height");
		};
	}, []);
	if (items.length === 0) {
		return null;
	}
	const done = items.filter((i) => i.status === "done").length;
	const failed = items.filter((i) => i.status === "error").length;
	const active = items.filter(
		(i) => i.status === "uploading" || i.status === "queued"
	).length;
	const totalBytes = items.reduce((sum, i) => sum + i.size, 0);
	const sentBytes = items.reduce((sum, i) => sum + i.size * i.progress, 0);
	const overall = totalBytes > 0 ? (sentBytes / totalBytes) * 100 : 0;

	let title = `Uploaded ${done} of ${items.length}`;
	if (active > 0) {
		title = `Uploading ${active} file${active === 1 ? "" : "s"}… ${Math.round(overall)}%`;
	} else if (failed > 0) {
		title = `${failed} upload${failed === 1 ? "" : "s"} failed`;
	}

	return (
		<section
			aria-label="Uploads"
			className="fixed right-4 bottom-4 left-4 z-40 overflow-hidden rounded-md border bg-popover shadow-2xl shadow-black/50 sm:right-auto sm:w-96"
			data-upload-queue=""
			ref={measureRef}
		>
			<header className="flex items-center gap-2 border-b px-3 py-2">
				<span className="flex-1 font-medium text-xs">{title}</span>
				{failed > 0 && active === 0 ? (
					<Button onClick={onRetryFailed} size="xs" variant="ghost">
						Retry failed
					</Button>
				) : null}
				{active === 0 ? (
					<Button onClick={onClear} size="xs" variant="ghost">
						Clear
					</Button>
				) : null}
				<Button
					aria-label={collapsed ? "Expand uploads" : "Collapse uploads"}
					onClick={toggle}
					size="icon-xs"
					variant="ghost"
				>
					<ChevronDown
						className={cn("transition-transform", collapsed && "rotate-180")}
					/>
				</Button>
			</header>
			{active > 0 ? (
				<div className="h-0.5 w-full bg-foreground/10">
					<div
						className="h-full bg-foreground transition-[width]"
						style={{ width: `${overall}%` }}
					/>
				</div>
			) : null}
			{collapsed ? null : (
				<ul className="max-h-72 divide-y overflow-auto">
					{items.map((item) => (
						<UploadRow
							item={item}
							key={item.id}
							onDismiss={onDismiss}
							onRetry={onRetry}
						/>
					))}
				</ul>
			)}
		</section>
	);
}
