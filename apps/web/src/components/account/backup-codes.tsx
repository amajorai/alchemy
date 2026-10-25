"use client";

import { Button } from "@alchemy/ui/components/button";
import { Copy, Download } from "lucide-react";
import { useCallback } from "react";
import { toast } from "sonner";

import {
	BACKUP_CODES_FILE_NAME,
	backupCodesText,
} from "@/lib/account-security";

function downloadText(text: string, fileName: string): void {
	const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	document.body.append(link);
	link.click();
	link.remove();
	URL.revokeObjectURL(url);
}

/** Backup codes, shown once after enabling 2FA or regenerating (v6 L8). */
export function BackupCodes({
	autoFocusCopy = false,
	codes,
	email,
}: {
	/** Focus Copy on mount (a dialog step that replaced the focused form). */
	autoFocusCopy?: boolean;
	codes: readonly string[];
	email: string;
}) {
	const onDownload = useCallback(
		() => downloadText(backupCodesText(codes, email), BACKUP_CODES_FILE_NAME),
		[codes, email]
	);
	const onCopy = useCallback(async () => {
		try {
			await navigator.clipboard.writeText(codes.join("\n"));
			toast.success("Backup codes copied");
		} catch {
			toast.error("Could not access the clipboard");
		}
	}, [codes]);
	return (
		<div className="grid gap-3">
			<p className="text-muted-foreground text-sm">
				Save these codes somewhere safe, like a password manager. Each one signs
				you in once if you lose your authenticator. They won't be shown again.
			</p>
			<ul
				aria-label="Backup codes"
				className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border bg-muted/30 px-4 py-3 font-mono text-sm"
			>
				{codes.map((code) => (
					<li key={code}>{code}</li>
				))}
			</ul>
			<div className="flex flex-wrap gap-2">
				<Button
					autoFocus={autoFocusCopy}
					onClick={onCopy}
					size="sm"
					variant="outline"
				>
					<Copy /> Copy
				</Button>
				<Button onClick={onDownload} size="sm" variant="outline">
					<Download /> Download
				</Button>
			</div>
		</div>
	);
}
