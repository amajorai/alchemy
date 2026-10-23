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
	"px-3 py-1.5 text-muted-foreground text-sm transition-colors hover:text-foreground";

export default function Header() {
	const pathname = usePathname();
	const isActive = (prefix: string) =>
		pathname === prefix || pathname.startsWith(`${prefix}/`);

	return (
		<header className="sticky top-0 z-40 border-border/60 border-b bg-background/80 backdrop-blur-md supports-[backdrop-filter]:bg-background/60">
			<div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-4 px-4">
				<div className="flex items-center gap-6">
					<Link aria-label="Alchemy home" href={routes.home}>
						<Logo />
					</Link>
					<nav aria-label="Main" className="hidden items-center md:flex">
						<DropdownMenu>
							<DropdownMenuTrigger
								className={cn(
									NAV_LINK,
									"flex items-center gap-1 outline-none",
									isActive("/games") && "text-foreground"
								)}
							>
								Games <ChevronDown className="size-3.5" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start" className="w-64">
								<DropdownMenuGroup>
									{GAME_LIST.map((game) => (
										<DropdownMenuItem
											className="gap-3 py-2"
											key={game.id}
											render={<Link href={routes.game(game.id)} />}
										>
											<GameIcon className="size-7" gameId={game.id} />
											<span className="flex flex-col">
												<span className="font-medium">{game.name}</span>
												<span className="text-muted-foreground">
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
							Docs <ExternalLink className="size-3" />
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
					<Link
						className={cn(
							buttonVariants({ size: "sm" }),
							"hidden sm:inline-flex"
						)}
						href={routes.deploy()}
					>
						Deploy a server
					</Link>
					<ModeToggle />
					<UserMenu />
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
						variant="outline"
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
					<p className="px-2 pt-2 pb-1 text-muted-foreground text-xs uppercase tracking-wider">
						Games
					</p>
					{GAME_LIST.map((game) => (
						<Link
							className="flex items-center gap-3 px-2 py-2 text-sm hover:bg-muted"
							href={routes.game(game.id)}
							key={game.id}
						>
							<GameIcon className="size-6" gameId={game.id} />
							{game.name}
						</Link>
					))}
					<div className="my-2 border-t" />
					<Link
						className="px-2 py-2 text-sm hover:bg-muted"
						href={routes.pricing}
					>
						Pricing
					</Link>
					<a
						className="px-2 py-2 text-sm hover:bg-muted"
						href={DOCS_URL}
						rel="noopener"
						target="_blank"
					>
						Docs
					</a>
					<Link
						className="px-2 py-2 text-sm hover:bg-muted"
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
