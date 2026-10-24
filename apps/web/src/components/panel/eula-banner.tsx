"use client";

import { MINECRAFT_EULA } from "@alchemy/shared/games";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FileCheck2, Loader2 } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { EulaCheckbox } from "@/components/eula-checkbox";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { eulaPromptNeeded, eulaUrl } from "@/lib/eula";
import { queryKeys } from "@/lib/query-keys";

import { usePanel } from "./panel-context";

/**
 * v5 B7: existing Minecraft servers created before explicit EULA
 * acceptance must accept it before the next start, restart, redeploy or
 * reinstall (the API answers 409 `eula_required` until then).
 */
export function EulaBanner() {
	const { server, game, can } = usePanel();
	const queryClient = useQueryClient();
	const [checked, setChecked] = useState(false);
	const accept = useMutation({
		mutationFn: () => api.acceptEula(server.id),
		onError: (error) =>
			toast.error(`Could not accept the EULA: ${errorMessage(error)}`),
		onSuccess: (next) => {
			queryClient.setQueryData(queryKeys.server(server.id), next);
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			toast.success("EULA accepted. The server can start again.");
		},
	});
	const onAccept = useCallback(() => accept.mutate(), [accept]);
	if (!eulaPromptNeeded(server)) {
		return null;
	}
	const eula = { ...(game.eula ?? MINECRAFT_EULA), url: eulaUrl(server) };
	const allowed = can("power");
	return (
		<Alert role="status">
			<FileCheck2 />
			<AlertTitle>Accept the {eula.name} to keep using this server</AlertTitle>
			<AlertDescription className="grid gap-3">
				<p>
					{game.name} servers need the operator to accept Mojang's license.
					Until it's accepted the server won't start, restart or redeploy. Your
					world and files are not affected.
				</p>
				{allowed ? (
					<div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
						<EulaCheckbox
							checked={checked}
							disabled={accept.isPending}
							eula={eula}
							onCheckedChange={setChecked}
						/>
						<Button
							className="shrink-0"
							disabled={!checked || accept.isPending}
							onClick={onAccept}
							size="sm"
						>
							{accept.isPending ? <Loader2 className="animate-spin" /> : null}
							Accept
						</Button>
					</div>
				) : (
					<p>
						Ask the server owner or a member with power access to accept it.
					</p>
				)}
			</AlertDescription>
		</Alert>
	);
}
