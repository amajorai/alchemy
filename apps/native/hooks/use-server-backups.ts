import type { BackupsResponse } from "@alchemy/shared/backups-offsite";
import { useCallback, useEffect, useRef, useState } from "react";

import { api, errorMessage } from "@/lib/api";
import { parseBackups } from "@/lib/backups";

interface ServerBackupsState {
	/** Last load error; the previous list is kept. */
	error: string | null;
	loading: boolean;
	view: BackupsResponse | null;
}

/**
 * Backups of a server (v7 P6). Loaded when enabled, and refetched when
 * `version` changes (the socket saw a backup change) or the server's
 * status changes. Pass `enabled: false` without the `backups` permission.
 */
export function useServerBackups(
	serverId: string,
	enabled: boolean,
	status: string | null,
	version: number
) {
	const [state, setState] = useState<ServerBackupsState>({
		error: null,
		loading: enabled,
		view: null,
	});
	const controllerRef = useRef<AbortController | null>(null);

	const load = useCallback(async () => {
		if (!(enabled && serverId)) {
			return;
		}
		controllerRef.current?.abort();
		const controller = new AbortController();
		controllerRef.current = controller;
		try {
			const body = await api.getBackups(serverId, controller.signal);
			if (!controller.signal.aborted) {
				setState({ error: null, loading: false, view: parseBackups(body) });
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				setState((prev) => ({
					...prev,
					error: errorMessage(error),
					loading: false,
				}));
			}
		}
	}, [enabled, serverId]);

	// `status` and `version` are refetch triggers, not inputs of `load`.
	// biome-ignore lint/correctness/useExhaustiveDependencies: refetch triggers
	useEffect(() => {
		load();
	}, [load, status, version]);

	useEffect(() => () => controllerRef.current?.abort(), []);

	return { ...state, reload: load };
}
