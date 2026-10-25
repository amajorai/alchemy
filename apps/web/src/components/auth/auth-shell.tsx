import type { ReactNode } from "react";

import { LogoMark } from "@/components/logo";

/**
 * Centered single-column frame shared by the sign-in, password reset and
 * two-factor pages (same layout as the sign-in form).
 */
export function AuthShell({
	title,
	description,
	children,
	footer,
}: {
	title: string;
	description?: ReactNode;
	children: ReactNode;
	footer?: ReactNode;
}) {
	return (
		<div className="px-4 pb-16">
			<div className="mx-auto mt-16 w-full max-w-sm">
				<LogoMark className="mx-auto mb-8 size-7" />
				<h1 className="mb-2 text-center font-semibold text-2xl tracking-[-0.04em]">
					{title}
				</h1>
				{description ? (
					<p className="mb-8 text-center text-muted-foreground text-sm">
						{description}
					</p>
				) : null}
				{children}
				{footer ? (
					<div className="mt-6 border-t pt-4 text-center text-muted-foreground text-sm">
						{footer}
					</div>
				) : null}
			</div>
		</div>
	);
}
