"use client";

import type { GameDefinition } from "@alchemy/shared/games";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { ExternalLink, Info, TriangleAlert } from "lucide-react";

import { publicPlayWarnings } from "@/lib/gslt";

/**
 * CS2/TF2 Steam GSLT warning (v5 B10), shown in the deploy wizard, the
 * Startup variables card and the Connect card while the token is empty.
 */
export function PublicPlayAlert({
	game,
	values,
	className,
}: {
	game: GameDefinition;
	values: Record<string, string>;
	className?: string;
}) {
	const warnings = publicPlayWarnings(game, values);
	if (warnings.length === 0) {
		return null;
	}
	return (
		<div className={className}>
			{warnings.map((warning) => (
				<Alert
					className={
						warning.severity === "blocking"
							? "border-amber-500/40 text-amber-700 dark:text-amber-300"
							: undefined
					}
					key={warning.key}
					role="note"
				>
					{warning.severity === "blocking" ? <TriangleAlert /> : <Info />}
					<AlertTitle>{warning.title}</AlertTitle>
					<AlertDescription>
						<p>{warning.message}</p>
						<a
							className="mt-1 inline-flex items-center gap-1 underline underline-offset-2"
							href={warning.href}
							rel="noopener noreferrer"
							target="_blank"
						>
							Get a token on Steam{" "}
							<ExternalLink aria-hidden className="size-3" />
							<span className="sr-only"> (opens in a new tab)</span>
						</a>
					</AlertDescription>
				</Alert>
			))}
		</div>
	);
}
