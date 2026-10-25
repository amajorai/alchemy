"use client";

import { cn } from "@alchemy/ui/lib/utils";
import {
	Database,
	HardDriveUpload,
	History,
	KeyRound,
	ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { routes } from "@/lib/routes";

const LINKS = [
	{ href: routes.accountSecurity, icon: ShieldCheck, label: "Security" },
	{ href: routes.accountApiKeys, icon: KeyRound, label: "API keys" },
	{ href: routes.accountSftp, icon: HardDriveUpload, label: "SFTP" },
	{ href: routes.accountAudit, icon: History, label: "Audit log" },
	{ href: routes.accountData, icon: Database, label: "Data & deletion" },
] as const;

export function AccountNav() {
	const pathname = usePathname();
	return (
		<nav aria-label="Account" className="border-b">
			<ul className="-mb-px flex gap-0.5 overflow-x-auto">
				{LINKS.map(({ href, icon: Icon, label }) => {
					const active = pathname === href;
					return (
						<li key={href}>
							<Link
								aria-current={active ? "page" : undefined}
								className={cn(
									"relative flex h-11 items-center gap-1.5 px-2.5 text-[13px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
									active &&
										"text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground"
								)}
								href={href}
							>
								<Icon className="size-3.5 opacity-70" />
								{label}
							</Link>
						</li>
					);
				})}
			</ul>
		</nav>
	);
}
