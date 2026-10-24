"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";

import { errorMessage } from "@/lib/errors";
import { panelKeys } from "@/lib/panel/queries";

export interface RunOptions {
	/** Directories whose listings should be refreshed afterwards. */
	dirs: string[];
	error: string;
	success?: string;
}

/** Wraps file operations with toasts and listing invalidation. */
export function useFileOps(serverId: string) {
	const queryClient = useQueryClient();

	const refresh = useCallback(
		(dirs: string[]) => {
			for (const dir of new Set(dirs)) {
				queryClient.invalidateQueries({
					queryKey: panelKeys.files(serverId, dir),
				});
			}
		},
		[queryClient, serverId]
	);

	const run = useCallback(
		async (
			fn: () => Promise<unknown>,
			options: RunOptions
		): Promise<boolean> => {
			try {
				await fn();
				if (options.success) {
					toast.success(options.success);
				}
				return true;
			} catch (error) {
				toast.error(`${options.error}: ${errorMessage(error)}`);
				return false;
			} finally {
				refresh(options.dirs);
			}
		},
		[refresh]
	);

	return { refresh, run };
}
