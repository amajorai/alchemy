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

import { DOCS_URL, routes } from "@/lib/routes";

import { GameIcon } from "./game-icon";
import { Logo } from "./logo";
import { ModeToggle } from "./mode-toggle";
import UserMenu from "./user-menu";

const NAV_LINK =
	"rounded-md px-2.5 py-1.5 text-[13px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground";

export default function Header() {
	const pathname = usePathname();
	const isActive = (prefix: string) =>
		pathname === prefix || pathname.startsWith(`${prefix}/`);

	return (
		<header className="sticky top-0 z-40 border-b bg-background/90 backdrop-blur-xl backdrop-saturate-150 supports-[backdrop-filter]:bg-background/85">
			<div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
				<div className="flex items-center gap-5">
					<Link aria-label="Alchemy home" href={routes.home}>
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
									"flex items-center gap-1 outline-none",
									isActive("/games") && "text-foreground"
								)}
							>
								Games <ChevronDown className="size-3 opacity-60" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start" className="w-72">
								<DropdownMenuGroup>
									{GAME_LIST.map((game) => (
										<DropdownMenuItem
											className="gap-3 py-2"
											key={game.id}
											render={<Link href={routes.game(game.id)} />}
										>
											<GameIcon className="size-8" gameId={game.id} />
											<span className="flex flex-col">
												<span className="font-medium">{game.name}</span>
												<span className="font-mono text-[11px] text-muted-foreground">
													{game.shortName}
												</span>
											</span>
										</DropdownMenuItem>
									))}
								</DropdownMenuGroup>
							</DropdownMenuContent>
						</DropdownMenu>
						<Link
							className={cn(
								NAV_LINK,
								isActive("/pricing") && "text-foreground"
							)}
							href={routes.pricing}
						>
							Pricing
						</Link>
						<a
							className={cn(NAV_LINK, "flex items-center gap-1")}
							href={DOCS_URL}
							rel="noopener"
							target="_blank"
						>
							Docs <ExternalLink className="size-3 opacity-60" />
						</a>
						<Link
							className={cn(
								NAV_LINK,
								(isActive("/dashboard") || isActive("/servers")) &&
									"text-foreground"
							)}
							href={routes.dashboard}
						>
							Dashboard
						</Link>
					</nav>
				</div>
				<div className="flex items-center gap-2">
					<ModeToggle />
					<UserMenu />
					<Link
						className={cn(
							buttonVariants({ size: "sm" }),
							"hidden h-8 rounded-full px-3.5 sm:inline-flex"
						)}
						href={routes.deploy()}
					>
						Deploy
					</Link>
					<MobileNav />
				</div>
			</div>
		</header>
	);
}

function MobileNav() {
	return (
		<Sheet>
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
					<p className="label-caps px-2 pt-2 pb-1">Games</p>
					{GAME_LIST.map((game) => (
						<Link
							className="flex items-center gap-3 rounded-md px-2 py-2 text-sm hover:bg-foreground/[0.05]"
							href={routes.game(game.id)}
							key={game.id}
						>
							<GameIcon className="size-6" gameId={game.id} />
							{game.name}
						</Link>
					))}
					<div className="my-2 border-t" />
					<Link
						className="rounded-md px-2 py-2 text-sm hover:bg-foreground/[0.05]"
						href={routes.pricing}
					>
						Pricing
					</Link>
					<a
						className="rounded-md px-2 py-2 text-sm hover:bg-foreground/[0.05]"
						href={DOCS_URL}
						rel="noopener"
						target="_blank"
					>
						Docs
					</a>
					<Link
						className="rounded-md px-2 py-2 text-sm hover:bg-foreground/[0.05]"
						href={routes.dashboard}
					>
						Dashboard
					</Link>
					<Link
						className={cn(buttonVariants({ size: "lg" }), "mt-3 rounded-full")}
						href={routes.deploy()}
					>
						Deploy a server
					</Link>
				</nav>
			</SheetContent>
		</Sheet>
	);
}
