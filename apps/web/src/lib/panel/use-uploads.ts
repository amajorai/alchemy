"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";

import { isEmptyDirMarker, type PendingUpload } from "./dropped-files";
import { joinPath } from "./paths";

/** Parallel uploads (each file is its own request so progress is per-file). */
const CONCURRENCY = 3;

export type UploadStatus = "queued" | "uploading" | "done" | "error";

export interface UploadItem {
	error?: string;
	/** Present for files; null for "create empty folder" items. */
	file: File | null;
	id: string;
	/** Display path relative to the drop target, e.g. "plugins/foo.jar". */
	label: string;
	/** 0..1 */
	progress: number;
	size: number;
	status: UploadStatus;
	/** Destination directory (relative to the data root). */
	targetDir: string;
}

let nextId = 0;

/**
 * Upload queue with per-file progress, limited concurrency and retry.
 * `onSettled(dirs)` fires whenever the queue drains, with the directories
 * that received files (to refresh listings).
 */
export function useUploads(
	serverId: string,
	onSettled: (dirs: string[]) => void
) {
	const [items, setItems] = useState<UploadItem[]>([]);
	const itemsRef = useRef<UploadItem[]>([]);
	const runningRef = useRef(0);
	const touchedDirsRef = useRef(new Set<string>());
	const onSettledRef = useRef(onSettled);

	useEffect(() => {
		onSettledRef.current = onSettled;
	}, [onSettled]);

	const update = useCallback((id: string, patch: Partial<UploadItem>) => {
		itemsRef.current = itemsRef.current.map((item) =>
			item.id === id ? { ...item, ...patch } : item
		);
		setItems(itemsRef.current);
	}, []);

	const runOne = useCallback(
		async (item: UploadItem) => {
			update(item.id, { error: undefined, progress: 0, status: "uploading" });
			try {
				if (item.file) {
					await api.files.upload(serverId, item.targetDir, [item.file], (p) =>
						update(item.id, { progress: p })
					);
				} else {
					await api.files.mkdir(serverId, item.targetDir);
				}
				touchedDirsRef.current.add(item.targetDir);
				update(item.id, { progress: 1, status: "done" });
			} catch (error) {
				update(item.id, { error: errorMessage(error), status: "error" });
			}
		},
		[serverId, update]
	);

	const pump = useCallback(() => {
		while (runningRef.current < CONCURRENCY) {
			const next = itemsRef.current.find((item) => item.status === "queued");
			if (!next) {
				break;
			}
			runningRef.current += 1;
			// Mark immediately so the next loop iteration skips it.
			update(next.id, { status: "uploading" });
			runOne(next).finally(() => {
				runningRef.current -= 1;
				const pending = itemsRef.current.some(
					(i) => i.status === "queued" || i.status === "uploading"
				);
				if (!pending && runningRef.current === 0) {
					const dirs = [...touchedDirsRef.current];
					touchedDirsRef.current.clear();
					onSettledRef.current(dirs);
				}
				pump();
			});
		}
	}, [runOne, update]);

	const enqueue = useCallback(
		(uploads: PendingUpload[], baseDir: string) => {
			if (uploads.length === 0) {
				return;
			}
			const added: UploadItem[] = uploads.map((upload) => {
				nextId += 1;
				const targetDir = joinPath(baseDir, upload.relativeDir);
				const marker = isEmptyDirMarker(upload);
				return {
					file: marker ? null : upload.file,
					id: `upload-${nextId}`,
					label: marker
						? `${upload.relativeDir}/`
						: joinPath(upload.relativeDir, upload.file.name),
					progress: 0,
					size: marker ? 0 : upload.file.size,
					status: "queued",
					targetDir,
				};
			});
			itemsRef.current = [...itemsRef.current, ...added];
			setItems(itemsRef.current);
			pump();
		},
		[pump]
	);

	const retry = useCallback(
		(id: string) => {
			update(id, { error: undefined, progress: 0, status: "queued" });
			pump();
		},
		[pump, update]
	);

	const retryFailed = useCallback(() => {
		itemsRef.current = itemsRef.current.map((item) =>
			item.status === "error"
				? { ...item, error: undefined, progress: 0, status: "queued" }
				: item
		);
		setItems(itemsRef.current);
		pump();
	}, [pump]);

	const clearFinished = useCallback(() => {
		itemsRef.current = itemsRef.current.filter(
			(item) => item.status === "queued" || item.status === "uploading"
		);
		setItems(itemsRef.current);
	}, []);

	const dismiss = useCallback((id: string) => {
		itemsRef.current = itemsRef.current.filter(
			(item) => item.id !== id || item.status === "uploading"
		);
		setItems(itemsRef.current);
	}, []);

	const active = items.some(
		(item) => item.status === "queued" || item.status === "uploading"
	);

	return { active, clearFinished, dismiss, enqueue, items, retry, retryFailed };
}
