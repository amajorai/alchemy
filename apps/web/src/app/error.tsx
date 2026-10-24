"use client";

import { Button, buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import Link from "next/link";

import { routes } from "@/lib/routes";

/** Route error boundary (v5 H9); `digest` matches the server logs. */
export default function RouteError({
	error,
	retry,
}: {
	error: unknown;
	retry: () => void;
}) {
	const digest =
		error instanceof Error &&
		"digest" in error &&
		typeof error.digest === "string"
			? error.digest
			: null;
	return (
		<div className="mx-auto flex w-full max-w-xl flex-1 flex-col items-center justify-center gap-4 px-4 py-24 text-center">
			<p className="font-mono text-muted-foreground text-sm">Error</p>
			<h1 className="font-semibold text-3xl tracking-[-0.04em]">
				Something went wrong
			</h1>
			<p className="text-muted-foreground">
				Try again. If it keeps happening, contact support
				{digest ? " and mention the reference below" : ""}.
			</p>
			{digest ? (
				<code className="rounded-md border px-2 py-1 font-mono text-xs">
					{digest}
				</code>
			) : null}
			<div className="mt-4 flex flex-wrap justify-center gap-2">
				<Button onClick={retry}>Try again</Button>
				<Link
					className={cn(buttonVariants({ variant: "outline" }))}
					href={routes.support}
				>
					Get help
				</Link>
			</div>
		</div>
	);
}
