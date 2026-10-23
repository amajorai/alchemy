"use client";

import { Skeleton } from "@alchemy/ui/components/skeleton";
import { Suspense } from "react";

import { AgentGate } from "../state-screens";
import { FileManager } from "./file-manager";

export function FilesTab() {
	return (
		<AgentGate>
			<Suspense fallback={<Skeleton className="h-96 w-full" />}>
				<FileManager />
			</Suspense>
		</AgentGate>
	);
}
