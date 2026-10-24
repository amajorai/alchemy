import type { GameServerDto } from "@alchemy/shared/api";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";

import { api, errorMessage } from "@/lib/api";
import { isTransitional } from "@/lib/format";

const IDLE_POLL_MS = 30_000;
const BUSY_POLL_MS = 5000;

interface ServersState {
	error: string | null;
	loading: boolean;
	refreshing: boolean;
	servers: GameServerDto[];
}

/** Server list with pull-to-refresh and focus-aware polling. */
export function useServers(enabled: boolean) {
	const [state, setState] = useState<ServersState>({
		error: null,
		loading: true,
		refreshing: false,
		servers: [],
	});
	const inFlight = useRef<AbortController | null>(null);

	const load = useCallback(
		async (mode: "initial" | "refresh" | "silent") => {
			if (!enabled) {
				return;
			}
			inFlight.current?.abort();
			const controller = new AbortController();
			inFlight.current = controller;
			setState((prev) => ({
				...prev,
				loading: mode === "initial" && prev.servers.length === 0,
				refreshing: mode === "refresh",
			}));
			try {
				const { servers } = await api.listServers(controller.signal);
				if (controller.signal.aborted) {
					return;
				}
				const visible = servers
					.filter((s) => s.status !== "deleted")
					.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
				setState({
					error: null,
					loading: false,
					refreshing: false,
					servers: visible,
				});
			} catch (error) {
				if (controller.signal.aborted) {
					return;
				}
				setState((prev) => ({
					...prev,
					error: errorMessage(error),
					loading: false,
					refreshing: false,
				}));
			}
		},
		[enabled]
	);

	useEffect(() => {
		if (enabled) {
			load("initial");
		} else {
			setState({ error: null, loading: false, refreshing: false, servers: [] });
		}
		return () => inFlight.current?.abort();
	}, [enabled, load]);

	const busy = state.servers.some((s) => isTransitional(s.status));

	useFocusEffect(
		useCallback(() => {
			if (!enabled) {
				return;
			}
			load("silent");
			const timer = setInterval(
				() => load("silent"),
				busy ? BUSY_POLL_MS : IDLE_POLL_MS
			);
			return () => clearInterval(timer);
		}, [enabled, busy, load])
	);

	/** Replace one server in the list (after a mutation returned a fresh DTO). */
	const upsert = useCallback((server: GameServerDto) => {
		setState((prev) => ({
			...prev,
			servers: prev.servers.map((s) => (s.id === server.id ? server : s)),
		}));
	}, []);

	return {
		...state,
		refresh: () => load("refresh"),
		reload: () => load("silent"),
		upsert,
	};
}
