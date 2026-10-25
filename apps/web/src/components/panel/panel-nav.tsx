"use client";

import { supportsWorlds } from "@alchemy/shared/worlds";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@alchemy/ui/components/popover";
import { cn } from "@alchemy/ui/lib/utils";
import { ChevronDown } from "lucide-react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { canSeeTab } from "@/lib/panel/access";

import { GuardedLink } from "./navigation-guard";
import { usePanel } from "./panel-context";

/**
 * Panel sections. `more: true` tabs are rarely used and live under the
 * "More" overflow so the strip stays at seven entries or fewer.
 */
const TABS = [
	{ label: "Overview", more: false, segment: "" },
	{ label: "Console", more: false, segment: "console" },
	{ label: "Files", more: false, segment: "files" },
	{ label: "Players", more: false, segment: "players" },
	{ label: "Mods", more: false, segment: "mods" },
	{ label: "Backups", more: false, segment: "backups" },
	{ label: "Settings", more: false, segment: "settings" },
	{ label: "Worlds", more: true, segment: "worlds" },
	{ label: "Schedules", more: true, segment: "schedules" },
	{ label: "Activity", more: true, segment: "activity" },
	{ label: "Assistant", more: true, segment: "assistant" },
] as const;

const TAB_LINK =
	"relative flex h-11 items-center whitespace-nowrap text-muted-foreground text-sm outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:underline focus-visible:underline-offset-4";

const ACTIVE_UNDERLINE =
	"text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-foreground";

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

/** Width of the edge fade that hints at tabs scrolled out of view. */
const FADE = "32px";

/** A mask that fades out whichever edge has hidden tabs behind it. */
function edgeMask(edges: { end: boolean; start: boolean }): string | undefined {
	if (!(edges.start || edges.end)) {
		return;
	}
	const start = edges.start ? `transparent, black ${FADE}` : "black";
	const end = edges.end ? `black calc(100% - ${FADE}), transparent` : "black";
	return `linear-gradient(to right, ${start}, ${end})`;
}

interface NavTab {
	active: boolean;
	href: string;
	label: string;
	more: boolean;
}

function MoreTabs({ tabs }: { tabs: NavTab[] }) {
	const [open, setOpen] = useState(false);
	const pathname = usePathname();
	const activeTab = tabs.find((tab) => tab.active);
	const onOpenChange = useCallback((next: boolean) => setOpen(next), []);
	const close = useCallback(() => setOpen(false), []);

	// Close once a link inside has navigated.
	useEffect(() => {
		if (pathname) {
			setOpen(false);
		}
	}, [pathname]);

	return (
		<Popover onOpenChange={onOpenChange} open={open}>
			<PopoverTrigger
				className={cn(
					TAB_LINK,
					"gap-1 bg-transparent",
					activeTab && ACTIVE_UNDERLINE
				)}
			>
				{activeTab ? activeTab.label : "More"}
				<ChevronDown aria-hidden className="size-3.5 opacity-60" />
			</PopoverTrigger>
			<PopoverContent align="end" className="w-44 gap-0 p-1">
				<ul aria-label="More sections" className="flex flex-col">
					{tabs.map((tab) => (
						<li key={tab.label}>
							<GuardedLink
								aria-current={tab.active ? "page" : undefined}
								className={cn(
									"flex h-8 items-center rounded-sm px-2 text-muted-foreground text-sm outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground",
									tab.active && "text-foreground"
								)}
								href={tab.href}
								onClick={close}
							>
								{tab.label}
							</GuardedLink>
						</li>
					))}
				</ul>
			</PopoverContent>
		</Popover>
	);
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
	const tabs: NavTab[] = allowed.map((tab) => {
		const href = tab.segment ? `${basePath}/${tab.segment}` : basePath;
		const active = tab.segment
			? pathname === href || pathname.startsWith(`${href}/`)
			: pathname === basePath;
		return { active, href, label: tab.label, more: tab.more };
	});
	const primary = tabs.filter((tab) => !tab.more);
	const overflow = tabs.filter((tab) => tab.more);
	const activeHref = primary.find((tab) => tab.active)?.href;

	// Keep the active tab visible on narrow screens.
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
				className="scroll-px-4 overflow-x-auto px-4 [scrollbar-width:none] sm:px-0 [&::-webkit-scrollbar]:hidden"
				onScroll={update}
				ref={scrollerRef}
				style={{ maskImage: edgeMask(edges) }}
			>
				<ul className="flex min-w-max gap-6">
					{primary.map((tab) => (
						<li key={tab.label}>
							<GuardedLink
								aria-current={tab.active ? "page" : undefined}
								className={cn(TAB_LINK, tab.active && ACTIVE_UNDERLINE)}
								href={tab.href}
							>
								{tab.label}
							</GuardedLink>
						</li>
					))}
					{overflow.length > 0 ? (
						<li>
							<MoreTabs tabs={overflow} />
						</li>
					) : null}
				</ul>
			</nav>
		</div>
	);
}
