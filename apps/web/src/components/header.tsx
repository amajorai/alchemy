"use client";

import { GAME_LIST } from "@alchemy/shared/games";
import { Button, buttonVariants } from "@alchemy/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
	SheetTrigger,
} from "@alchemy/ui/components/sheet";
import { cn } from "@alchemy/ui/lib/utils";
import { ChevronDown, ExternalLink, Menu } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { authClient } from "@/lib/auth-client";
import { routes } from "@/lib/routes";
import { DOCS_URL } from "@/lib/site";

import { GameIcon } from "./game-icon";
import { Logo } from "./logo";
import { ModeToggle } from "./mode-toggle";
import UserMenu from "./user-menu";

const FOCUS_RING =
	"outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const NAV_LINK = `rounded-md px-2.5 py-1.5 text-muted-foreground text-sm transition-colors hover:text-foreground ${FOCUS_RING}`;

const MOBILE_LINK = `rounded-md px-2 py-2 text-muted-foreground text-sm hover:text-foreground aria-[current=page]:text-foreground ${FOCUS_RING}`;

function useActive() {
	const pathname = usePathname();
	return (prefix: string) =>
		pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** `aria-current="page"` for an active nav link. */
function current(active: boolean): "page" | undefined {
	return active ? "page" : undefined;
}

export default function Header() {
	const isActive = useActive();
	const dashboardActive = isActive("/dashboard") || isActive("/servers");
	const { data: session, isPending } = authClient.useSession();
	// Signed in, the dashboard's own "New server" is the create action.
	const showDeploy = !(isPending || session);

	return (
		<header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur-md">
			<div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
				<div className="flex items-center gap-6">
					<Link
						aria-label="Alchemy home"
						className={cn("rounded-md", FOCUS_RING)}
						href={routes.home}
					>
						<Logo />
					</Link>
					<nav
						aria-label="Main"
						className="hidden items-center gap-0.5 md:flex"
					>
						<DropdownMenu>
							<DropdownMenuTrigger
								className={cn(
									NAV_LINK,
									"flex items-center gap-1",
									isActive("/games") && "text-foreground"
								)}
							>
								Games <ChevronDown className="size-3 opacity-60" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start" className="w-60">
								<DropdownMenuGroup>
									{GAME_LIST.map((game) => (
										<DropdownMenuItem
											className="gap-2.5"
											key={game.id}
											render={<Link href={routes.game(game.id)} />}
										>
											<GameIcon className="size-4" gameId={game.id} />
											{game.name}
										</DropdownMenuItem>
									))}
								</DropdownMenuGroup>
							</DropdownMenuContent>
						</DropdownMenu>
						<Link
							aria-current={current(isActive("/pricing"))}
							className={cn(
								NAV_LINK,
								isActive("/pricing") && "text-foreground"
							)}
							href={routes.pricing}
						>
							Pricing
						</Link>
						{DOCS_URL ? (
							<a
								className={cn(NAV_LINK, "flex items-center gap-1")}
								href={DOCS_URL}
								rel="noopener"
								target="_blank"
							>
								Docs <ExternalLink aria-hidden className="size-3 opacity-60" />
								<span className="sr-only"> (opens in a new tab)</span>
							</a>
						) : null}
						<Link
							aria-current={current(dashboardActive)}
							className={cn(NAV_LINK, dashboardActive && "text-foreground")}
							href={routes.dashboard}
						>
							Dashboard
						</Link>
					</nav>
				</div>
				<div className="flex items-center gap-1.5">
					<ModeToggle />
					<UserMenu />
					{showDeploy ? (
						<Link
							className={cn(
								buttonVariants({ size: "sm" }),
								"hidden sm:inline-flex"
							)}
							href={routes.deploy()}
						>
							Deploy
						</Link>
					) : null}
					<MobileNav />
				</div>
			</div>
		</header>
	);
}

function MobileNav() {
	const pathname = usePathname();
	const isActive = useActive();
	const [open, setOpen] = useState(false);
	const onOpenChange = useCallback((next: boolean) => setOpen(next), []);
	// Close the sheet once a link has navigated.
	useEffect(() => {
		if (pathname) {
			setOpen(false);
		}
	}, [pathname]);

	return (
		<Sheet onOpenChange={onOpenChange} open={open}>
			<SheetTrigger
				render={
					<Button
						aria-label="Open navigation"
						className="md:hidden"
						size="icon"
						variant="ghost"
					/>
				}
			>
				<Menu />
			</SheetTrigger>
			<SheetContent side="right">
				<SheetHeader>
					<SheetTitle>
						<Logo />
					</SheetTitle>
				</SheetHeader>
				<nav aria-label="Mobile" className="flex flex-col gap-1 px-4 pb-6">
					<p className="px-2 pt-2 pb-1 text-[13px] text-muted-foreground">
						Games
					</p>
					{GAME_LIST.map((game) => (
						<Link
							aria-current={current(pathname === routes.game(game.id))}
							className={cn(MOBILE_LINK, "flex items-center gap-3")}
							href={routes.game(game.id)}
							key={game.id}
						>
							<GameIcon className="size-4" gameId={game.id} />
							{game.name}
						</Link>
					))}
					<div className="my-2 border-t" />
					<Link
						aria-current={current(isActive("/pricing"))}
						className={MOBILE_LINK}
						href={routes.pricing}
					>
						Pricing
					</Link>
					{DOCS_URL ? (
						<a
							className={cn(MOBILE_LINK, "flex items-center gap-1")}
							href={DOCS_URL}
							rel="noopener"
							target="_blank"
						>
							Docs <ExternalLink aria-hidden className="size-3 opacity-60" />
							<span className="sr-only"> (opens in a new tab)</span>
						</a>
					) : null}
					<Link
						aria-current={current(
							isActive("/dashboard") || isActive("/servers")
						)}
						className={MOBILE_LINK}
						href={routes.dashboard}
					>
						Dashboard
					</Link>
					<Link className={cn(buttonVariants(), "mt-3")} href={routes.deploy()}>
						Deploy a server
					</Link>
				</nav>
			</SheetContent>
		</Sheet>
	);
}
