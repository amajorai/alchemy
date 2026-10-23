"use client";

import { Button, buttonVariants } from "@alchemy/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { useQueryClient } from "@tanstack/react-query";
import { CreditCard, LayoutDashboard, LogOut } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback } from "react";
import { toast } from "sonner";

import { authClient } from "@/lib/auth-client";
import { routes } from "@/lib/routes";

export default function UserMenu() {
	const router = useRouter();
	const pathname = usePathname();
	const queryClient = useQueryClient();
	const { data: session, isPending } = authClient.useSession();

	const openBillingPortal = useCallback(async () => {
		try {
			const { error } = await authClient.customer.portal();
			if (error) {
				toast.error(error.message ?? "Could not open the billing portal");
			}
		} catch {
			toast.error("Could not open the billing portal");
		}
	}, []);

	const signOut = useCallback(() => {
		authClient.signOut({
			fetchOptions: {
				onSuccess: () => {
					queryClient.clear();
					router.push(routes.home);
				},
			},
		});
	}, [queryClient, router]);

	if (isPending) {
		return <Skeleton className="h-8 w-20" />;
	}

	if (!session) {
		return (
			<Link
				className={buttonVariants({ size: "sm", variant: "outline" })}
				href={routes.login(
					pathname === "/" || pathname === "/login" ? undefined : pathname
				)}
			>
				Sign in
			</Link>
		);
	}

	const initials = session.user.name
		.split(" ")
		.map((part) => part[0])
		.join("")
		.slice(0, 2)
		.toUpperCase();

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button aria-label="Account menu" size="sm" variant="outline" />
				}
			>
				<span className="flex size-5 items-center justify-center bg-gradient-to-br from-violet-500 to-cyan-500 font-semibold text-[10px] text-white">
					{initials || "?"}
				</span>
				<span className="hidden max-w-32 truncate sm:inline">
					{session.user.name}
				</span>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-56 bg-card">
				<DropdownMenuGroup>
					<DropdownMenuLabel className="truncate">
						{session.user.email}
					</DropdownMenuLabel>
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuGroup>
					<DropdownMenuItem render={<Link href={routes.dashboard} />}>
						<LayoutDashboard /> Dashboard
					</DropdownMenuItem>
					<DropdownMenuItem onClick={openBillingPortal}>
						<CreditCard /> Billing
					</DropdownMenuItem>
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuItem onClick={signOut} variant="destructive">
					<LogOut /> Sign out
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
