"use client";

import { cn } from "@alchemy/ui/lib/utils";
import {
	Archive,
	Bot,
	FolderOpen,
	History,
	LayoutDashboard,
	Settings,
	SquareTerminal,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { usePanel } from "./panel-context";

const TABS = [
	{ icon: LayoutDashboard, label: "Overview", segment: "" },
	{ icon: SquareTerminal, label: "Console", segment: "console" },
	{ icon: FolderOpen, label: "Files", segment: "files" },
	{ icon: Settings, label: "Settings", segment: "settings" },
	{ icon: Archive, label: "Backups", segment: "backups" },
	{ icon: History, label: "Activity", segment: "activity" },
	{ icon: Bot, label: "Assistant", segment: "assistant" },
] as const;

export function PanelNav() {
	const { basePath } = usePanel();
	const pathname = usePathname();
	return (
		<nav
			aria-label="Server panel"
			className="-mx-4 overflow-x-auto border-b px-4 [scrollbar-width:none] sm:mx-0 sm:px-0"
		>
			<ul className="flex min-w-max gap-0.5">
				{TABS.map((tab) => {
					const href = tab.segment ? `${basePath}/${tab.segment}` : basePath;
					const active = tab.segment
						? pathname === href || pathname.startsWith(`${href}/`)
						: pathname === basePath;
					const Icon = tab.icon;
					return (
						<li key={tab.label}>
							<Link
								aria-current={active ? "page" : undefined}
								className={cn(
									"group relative flex h-11 items-center px-0.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground",
									active &&
										"text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground"
								)}
								href={href as Route}
							>
								<span className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 transition-colors group-hover:bg-foreground/[0.06]">
									<Icon className="size-3.5 opacity-70" />
									{tab.label}
								</span>
							</Link>
						</li>
					);
				})}
			</ul>
		</nav>
	);
}
