/** A file to upload together with its path relative to the drop/upload target ("" for the target itself). */
export interface PendingUpload {
	file: File;
	/** Relative directory inside the target, using "/" (e.g. "plugins/WorldEdit"). */
	relativeDir: string;
}

/** Copy a File so it carries no `webkitRelativePath` (the API client would otherwise prefix it). */
function plainFile(file: File): File {
	return new File([file], file.name, {
		lastModified: file.lastModified,
		type: file.type,
	});
}

function relativeDirOf(relativePath: string): string {
	const index = relativePath.lastIndexOf("/");
	return index === -1 ? "" : relativePath.slice(0, index);
}

/** Files from an <input type="file" (webkitdirectory)> element. */
export function filesFromInput(list: FileList | null): PendingUpload[] {
	if (!list) {
		return [];
	}
	return Array.from(list, (file) => ({
		file: plainFile(file),
		relativeDir: relativeDirOf(file.webkitRelativePath || ""),
	}));
}

function readFile(entry: FileSystemFileEntry): Promise<File> {
	return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function readBatch(
	reader: FileSystemDirectoryReader
): Promise<FileSystemEntry[]> {
	return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

/** readEntries returns at most ~100 entries per call; keep reading until empty. */
async function readAllEntries(
	reader: FileSystemDirectoryReader,
	acc: FileSystemEntry[] = []
): Promise<FileSystemEntry[]> {
	const batch = await readBatch(reader);
	if (batch.length === 0) {
		return acc;
	}
	acc.push(...batch);
	return readAllEntries(reader, acc);
}

async function walkEntry(
	entry: FileSystemEntry,
	parentDir: string
): Promise<PendingUpload[]> {
	if (entry.isFile) {
		const file = await readFile(entry as FileSystemFileEntry);
		return [{ file: plainFile(file), relativeDir: parentDir }];
	}
	if (!entry.isDirectory) {
		return [];
	}
	const dir = parentDir ? `${parentDir}/${entry.name}` : entry.name;
	const children = await readAllEntries(
		(entry as FileSystemDirectoryEntry).createReader()
	);
	if (children.length === 0) {
		// Represent empty folders so they are still created.
		return [{ file: EMPTY_DIR_MARKER, relativeDir: dir }];
	}
	const nested = await Promise.all(
		children.map((child) => walkEntry(child, dir))
	);
	return nested.flat();
}

/** Sentinel "file" meaning: only create `relativeDir`. */
export const EMPTY_DIR_MARKER = new File([], ".alchemy-empty-dir");

export function isEmptyDirMarker(upload: PendingUpload): boolean {
	return upload.file === EMPTY_DIR_MARKER;
}

/**
 * Collect files from a drop event, walking dropped folders recursively
 * (DataTransferItem.webkitGetAsEntry) so relative paths are preserved.
 * Must be called synchronously inside the drop handler (items are only
 * readable during the event); the returned promise resolves later.
 */
export function filesFromDataTransfer(
	dataTransfer: DataTransfer
): Promise<PendingUpload[]> {
	const entries: FileSystemEntry[] = [];
	const looseFiles: File[] = [];
	for (const item of Array.from(dataTransfer.items)) {
		if (item.kind !== "file") {
			continue;
		}
		const entry =
			typeof item.webkitGetAsEntry === "function"
				? item.webkitGetAsEntry()
				: null;
		if (entry) {
			entries.push(entry);
		} else {
			const file = item.getAsFile();
			if (file) {
				looseFiles.push(file);
			}
		}
	}
	if (entries.length === 0 && looseFiles.length === 0) {
		looseFiles.push(...Array.from(dataTransfer.files));
	}
	return (async () => {
		const out: PendingUpload[] = looseFiles.map((file) => ({
			file: plainFile(file),
			relativeDir: "",
		}));
		const walked = await Promise.all(
			entries.map((entry) => walkEntry(entry, ""))
		);
		return [...out, ...walked.flat()];
	})();
}

/** Whether a drag event carries files (as opposed to text/links). */
export function dragHasFiles(event: React.DragEvent): boolean {
	return Array.from(event.dataTransfer.types).includes("Files");
}
