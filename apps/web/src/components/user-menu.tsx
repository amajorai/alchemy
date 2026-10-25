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
import {
	CreditCard,
	HardDriveUpload,
	KeyRound,
	LayoutDashboard,
	LogOut,
	Shield,
	ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback } from "react";
import { toast } from "sonner";

import { authClient } from "@/lib/auth-client";
import { routes } from "@/lib/routes";
import { useAccount, useBillingEnabled, useFeatures } from "@/lib/use-billing";

const AUTH_ROUTES = [
	"/login",
	"/sign-in",
	"/forgot-password",
	"/reset-password",
] as const;

export default function UserMenu() {
	const router = useRouter();
	const pathname = usePathname();
	const queryClient = useQueryClient();
	const { data: session, isPending } = authClient.useSession();
	const billingEnabled = useBillingEnabled();
	const account = useAccount(Boolean(session));
	const features = useFeatures();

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
		return <Skeleton className="size-8 rounded-full" />;
	}

	if (!session) {
		// No "Sign in" link while already on a sign-in or password page.
		if (AUTH_ROUTES.some((route) => pathname.startsWith(route))) {
			return null;
		}
		return (
			<Link
				className={buttonVariants({
					size: "sm",
					variant: "ghost",
				})}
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
					<Button
						aria-label="Account menu"
						className="rounded-full"
						size="icon-sm"
						variant="ghost"
					/>
				}
			>
				<span className="flex size-7 items-center justify-center rounded-full bg-muted font-medium text-[11px] text-foreground">
					{initials || "?"}
				</span>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-60">
				<DropdownMenuGroup>
					<DropdownMenuLabel className="truncate">
						<span className="block truncate font-medium text-foreground text-sm">
							{session.user.name}
						</span>
						{session.user.email}
					</DropdownMenuLabel>
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuGroup>
					<DropdownMenuItem render={<Link href={routes.dashboard} />}>
						<LayoutDashboard /> Dashboard
					</DropdownMenuItem>
					{billingEnabled ? (
						<DropdownMenuItem onClick={openBillingPortal}>
							<CreditCard /> Billing
						</DropdownMenuItem>
					) : null}
					{account.data ? (
						<DropdownMenuItem render={<Link href={routes.accountSecurity} />}>
							<ShieldCheck /> Security
						</DropdownMenuItem>
					) : null}
					{account.data ? (
						<DropdownMenuItem render={<Link href={routes.accountApiKeys} />}>
							<KeyRound /> API keys
						</DropdownMenuItem>
					) : null}
					{account.data && features.sftp ? (
						<DropdownMenuItem render={<Link href={routes.accountSftp} />}>
							<HardDriveUpload /> SFTP
						</DropdownMenuItem>
					) : null}
					{account.data?.isAdmin ? (
						<DropdownMenuItem render={<Link href={routes.admin} />}>
							<Shield /> Operator
						</DropdownMenuItem>
					) : null}
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuItem onClick={signOut} variant="destructive">
					<LogOut /> Sign out
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
