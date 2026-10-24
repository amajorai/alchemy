import { buttonVariants } from "@alchemy/ui/components/button";
import { cn } from "@alchemy/ui/lib/utils";
import type { Metadata } from "next";
import Link from "next/link";

import { routes } from "@/lib/routes";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = { robots: NO_INDEX, title: "Page not found" };

export default function NotFound() {
	return (
		<div className="mx-auto flex w-full max-w-xl flex-1 flex-col items-center justify-center gap-4 px-4 py-24 text-center">
			<p className="font-mono text-muted-foreground text-sm">404</p>
			<h1 className="font-semibold text-3xl tracking-[-0.04em]">
				This page doesn't exist
			</h1>
			<p className="text-muted-foreground">
				The link may be broken, or the page was moved.
			</p>
			<div className="mt-4 flex flex-wrap justify-center gap-2">
				<Link className={cn(buttonVariants())} href={routes.home}>
					Go home
				</Link>
				<Link
					className={cn(buttonVariants({ variant: "outline" }))}
					href={routes.dashboard}
				>
					Dashboard
				</Link>
			</div>
		</div>
	);
}
