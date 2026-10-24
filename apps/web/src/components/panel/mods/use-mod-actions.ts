"use client";

import type {
	InstalledMod,
	InstalledModsResponse,
	InstallModInput,
	InstallModResponse,
} from "@alchemy/shared/mods";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";

function upsertMod(
	prev: InstalledModsResponse | undefined,
	mod: InstalledMod
): InstalledModsResponse | undefined {
	if (!prev) {
		return prev;
	}
	const rest = prev.mods.filter((m) => m.path !== mod.path);
	return { ...prev, mods: [...rest, mod] };
}

/**
 * Install / update / remove mutations for the Mods tab (F4). `onInstalled`
 * fires after any successful install so the tab can show the restart banner.
 */
export function useModActions(
	onInstalled: (result: InstallModResponse) => void
) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const key = panelKeys.mods(server.id);

	const install = useMutation({
		mutationFn: (input: InstallModInput & { title?: string }) =>
			api.mods.install(server.id, {
				projectId: input.projectId,
				source: input.source,
				versionId: input.versionId,
			}),
		onError: (error, input) =>
			toast.error(
				`Could not install ${input.title ?? "the mod"}: ${errorMessage(error)}`
			),
		onSuccess: (result) => {
			queryClient.setQueryData<InstalledModsResponse>(key, (prev) =>
				upsertMod(prev, result.mod)
			);
			queryClient.invalidateQueries({ exact: true, queryKey: key });
			toast.success(
				`Installed ${result.mod.source?.title ?? result.mod.modrinth?.title ?? result.mod.fileName}`
			);
			onInstalled(result);
		},
	});

	const remove = useMutation({
		mutationFn: (mod: InstalledMod) => api.mods.remove(server.id, mod.fileName),
		onError: (error, mod) =>
			toast.error(`Could not remove ${mod.fileName}: ${errorMessage(error)}`),
		onSuccess: (_data, mod) => {
			queryClient.setQueryData<InstalledModsResponse>(key, (prev) =>
				prev
					? { ...prev, mods: prev.mods.filter((m) => m.path !== mod.path) }
					: prev
			);
			toast.success(`Removed ${mod.modrinth?.title ?? mod.fileName}`);
		},
	});

	/** Install `versionId` and delete the old jar when the file name changed. */
	const update = useMutation({
		mutationFn: async ({
			mod,
			versionId,
		}: {
			mod: InstalledMod;
			versionId: string;
		}) => {
			if (!mod.modrinth) {
				throw new Error("Only Modrinth installs can be updated");
			}
			const result = await api.mods.install(server.id, {
				projectId: mod.modrinth.projectId,
				versionId,
			});
			if (result.mod.fileName !== mod.fileName) {
				await api.mods.remove(server.id, mod.fileName);
			}
			return result;
		},
		onError: (error, { mod }) =>
			toast.error(
				`Could not update ${mod.modrinth?.title ?? mod.fileName}: ${errorMessage(error)}`
			),
		onSuccess: (result) => {
			queryClient.invalidateQueries({ queryKey: key });
			toast.success(
				`Updated ${result.mod.modrinth?.title ?? result.mod.fileName} to ${result.mod.modrinth?.versionNumber ?? "the latest version"}`
			);
			onInstalled(result);
		},
	});

	return { install, remove, update };
}
