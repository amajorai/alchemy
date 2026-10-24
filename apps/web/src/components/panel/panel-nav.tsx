"use client";

import { supportsWorlds } from "@alchemy/shared/worlds";
import { cn } from "@alchemy/ui/lib/utils";
import {
	Archive,
	Bot,
	CalendarClock,
	FolderOpen,
	Globe2,
	History,
	LayoutDashboard,
	Puzzle,
	Settings,
	SquareTerminal,
	Users,
} from "lucide-react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { canSeeTab } from "@/lib/panel/access";

import { GuardedLink } from "./navigation-guard";
import { usePanel } from "./panel-context";

const TABS = [
	{ icon: LayoutDashboard, label: "Overview", segment: "" },
	{ icon: SquareTerminal, label: "Console", segment: "console" },
	{ icon: FolderOpen, label: "Files", segment: "files" },
	{ icon: Users, label: "Players", segment: "players" },
	{ icon: Puzzle, label: "Mods", segment: "mods" },
	{ icon: Globe2, label: "Worlds", segment: "worlds" },
	{ icon: CalendarClock, label: "Schedules", segment: "schedules" },
	{ icon: Archive, label: "Backups", segment: "backups" },
	{ icon: Settings, label: "Settings", segment: "settings" },
	{ icon: History, label: "Activity", segment: "activity" },
	{ icon: Bot, label: "Assistant", segment: "assistant" },
] as const;

/** Which edges of the scrollable tab strip have hidden tabs behind them. */
function useEdgeFades(ref: React.RefObject<HTMLElement | null>) {
	const [edges, setEdges] = useState({ end: false, start: false });
	const update = useCallback(() => {
		const el = ref.current;
		if (!el) {
			return;
		}
		const start = el.scrollLeft > 1;
		const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
		setEdges((prev) =>
			prev.start === start && prev.end === end ? prev : { end, start }
		);
	}, [ref]);
	useEffect(() => {
		const el = ref.current;
		if (!el) {
			return;
		}
		update();
		const observer = new ResizeObserver(update);
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref, update]);
	return { edges, update };
}

export function PanelNav() {
	const { access, basePath, game } = usePanel();
	const pathname = usePathname();
	const scrollerRef = useRef<HTMLElement>(null);
	const { edges, update } = useEdgeFades(scrollerRef);
	const allowed = useMemo(
		() =>
			TABS.filter(
				(tab) =>
					canSeeTab(access, tab.segment) &&
					(tab.segment !== "worlds" || supportsWorlds(game.id))
			),
		[access, game.id]
	);
	const tabs = allowed.map((tab) => {
		const href = tab.segment ? `${basePath}/${tab.segment}` : basePath;
		const active = tab.segment
			? pathname === href || pathname.startsWith(`${href}/`)
			: pathname === basePath;
		return { ...tab, active, href };
	});
	const activeHref = tabs.find((tab) => tab.active)?.href;

	// Keep the active tab visible on narrow screens (e.g. deep links to Assistant).
	useEffect(() => {
		const el = scrollerRef.current;
		const active = activeHref
			? el?.querySelector<HTMLElement>(`a[href="${activeHref}"]`)
			: null;
		if (!(el && active) || el.scrollWidth <= el.clientWidth) {
			return;
		}
		const target =
			active.offsetLeft - (el.clientWidth - active.offsetWidth) / 2;
		el.scrollTo({ behavior: "smooth", left: Math.max(0, target) });
	}, [activeHref]);

	return (
		<div
			className="sticky top-14 z-30 -mx-4 border-b bg-background sm:mx-0"
			data-panel-nav=""
		>
			<nav
				aria-label="Server panel"
				className="overflow-x-auto px-4 [scrollbar-width:none] sm:px-0 [&::-webkit-scrollbar]:hidden"
				onScroll={update}
				ref={scrollerRef}
			>
				<ul className="flex min-w-max gap-0.5">
					{tabs.map(({ active, href, ...tab }) => {
						const Icon = tab.icon;
						return (
							<li key={tab.label}>
								<GuardedLink
									aria-current={active ? "page" : undefined}
									className={cn(
										"group relative flex h-11 items-center px-0.5 text-[13px] text-muted-foreground outline-none transition-colors hover:text-foreground",
										active &&
											"text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground"
									)}
									href={href}
								>
									<span className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 transition-colors group-hover:bg-foreground/[0.06] group-focus-visible:ring-2 group-focus-visible:ring-ring">
										<Icon className="size-3.5 opacity-70" />
										{tab.label}
									</span>
								</GuardedLink>
							</li>
						);
					})}
				</ul>
			</nav>
			<div
				aria-hidden
				className={cn(
					"pointer-events-none absolute inset-y-0 left-0 w-8 bg-gradient-to-r from-background to-transparent transition-opacity",
					edges.start ? "opacity-100" : "opacity-0"
				)}
			/>
			<div
				aria-hidden
				className={cn(
					"pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-background to-transparent transition-opacity",
					edges.end ? "opacity-100" : "opacity-0"
				)}
			/>
		</div>
	);
}
