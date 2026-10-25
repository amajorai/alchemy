import type { FileEntry } from "@alchemy/shared/protocol";
import { cn } from "@alchemy/ui/lib/utils";
import {
	File,
	FileArchive,
	FileCode,
	FileCog,
	FileImage,
	FileJson,
	FileText,
	Folder,
	Link2,
	Package,
	ScrollText,
} from "lucide-react";

import { extension, isArchive } from "@/lib/panel/paths";

const CONFIG = new Set([
	"properties",
	"cfg",
	"ini",
	"conf",
	"toml",
	"env",
	"yml",
	"yaml",
]);
const CODE = new Set([
	"js",
	"ts",
	"mjs",
	"sh",
	"bash",
	"py",
	"lua",
	"java",
	"xml",
	"html",
	"css",
	"sql",
]);
const IMAGES = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"svg",
	"ico",
	"bmp",
	"tga",
	"vtf",
]);
const PACKAGES = new Set([
	"jar",
	"vpk",
	"bsp",
	"mcpack",
	"mcworld",
	"dll",
	"so",
]);
const TEXT = new Set(["txt", "md", "csv"]);

export function FileIcon({
	entry,
	className,
}: {
	entry: Pick<FileEntry, "name" | "type">;
	className?: string;
}) {
	const base = cn("size-4 shrink-0", className);
	if (entry.type === "directory") {
		return (
			<Folder className={cn(base, "fill-foreground/15 text-foreground/80")} />
		);
	}
	if (entry.type === "symlink") {
		return <Link2 className={cn(base, "text-muted-foreground")} />;
	}
	const ext = extension(entry.name);
	if (isArchive(entry.name) || ext === "gz") {
		return <FileArchive className={cn(base, "text-foreground/70")} />;
	}
	if (ext === "json") {
		return <FileJson className={cn(base, "text-foreground/70")} />;
	}
	if (ext === "log") {
		return <ScrollText className={cn(base, "text-muted-foreground")} />;
	}
	if (CONFIG.has(ext)) {
		return <FileCog className={cn(base, "text-foreground/70")} />;
	}
	if (CODE.has(ext)) {
		return <FileCode className={cn(base, "text-foreground/70")} />;
	}
	if (IMAGES.has(ext)) {
		return <FileImage className={cn(base, "text-foreground/70")} />;
	}
	if (PACKAGES.has(ext)) {
		return <Package className={cn(base, "text-foreground/70")} />;
	}
	if (TEXT.has(ext)) {
		return <FileText className={cn(base, "text-muted-foreground")} />;
	}
	return <File className={cn(base, "text-muted-foreground")} />;
}
