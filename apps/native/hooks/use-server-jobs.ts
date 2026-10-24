import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/lib/api";
import { type JobRow, parseJobRows } from "@/lib/jobs";

interface ServerJobsState {
	/** False when the last fetch failed; the previous rows are kept. */
	ok: boolean;
	rows: JobRow[];
}

/**
 * Latest provisioning job summaries of a server (v3 H7/H8, no logs).
 * Refetched when `version` changes (a `job` frame reported a new job or
 * status) and when the server's lifecycle status changes.
 */
export function useServerJobs(
	serverId: string,
	status: string | null,
	version: number
): ServerJobsState {
	const [state, setState] = useState<ServerJobsState>({ ok: true, rows: [] });
	const controllerRef = useRef<AbortController | null>(null);

	const load = useCallback(async () => {
		if (!serverId) {
			return;
		}
		controllerRef.current?.abort();
		const controller = new AbortController();
		controllerRef.current = controller;
		try {
			const body = await api.getJobs(serverId, controller.signal);
			if (!controller.signal.aborted) {
				setState({ ok: true, rows: parseJobRows(body) });
			}
		} catch {
			if (!controller.signal.aborted) {
				setState((prev) => ({ ...prev, ok: false }));
			}
		}
	}, [serverId]);

	// `status` and `version` are refetch triggers, not inputs of `load`.
	// biome-ignore lint/correctness/useExhaustiveDependencies: refetch triggers
	useEffect(() => {
		load();
	}, [load, status, version]);

	useEffect(() => () => controllerRef.current?.abort(), []);

	return state;
}
