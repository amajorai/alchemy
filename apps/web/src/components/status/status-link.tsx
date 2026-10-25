"use client";

import type { Route } from "next";
import Link from "next/link";
import type { ComponentProps } from "react";

import { statusPageLink } from "@/lib/status";
import { useFeatures } from "@/lib/use-billing";

/**
 * Link to the platform status page (v6 M16): the catalog's external
 * `statusPageUrl` when set, else the in-app `/status`.
 */
export function StatusLink({
	children = "Status",
	...props
}: Omit<ComponentProps<"a">, "href">) {
	const link = statusPageLink(useFeatures());
	if (link.external) {
		return (
			<a {...props} href={link.href} rel="noopener noreferrer" target="_blank">
				{children}
			</a>
		);
	}
	return (
		<Link {...props} href={link.href as Route}>
			{children}
		</Link>
	);
}
