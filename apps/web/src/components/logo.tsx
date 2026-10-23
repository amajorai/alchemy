import { cn } from "@alchemy/ui/lib/utils";

export function LogoMark({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden
			className={cn("size-6", className)}
			fill="none"
			viewBox="0 0 32 32"
			xmlns="http://www.w3.org/2000/svg"
		>
			<defs>
				<linearGradient id="alchemy-logo" x1="0" x2="1" y1="0" y2="1">
					<stop offset="0%" stopColor="#a78bfa" />
					<stop offset="100%" stopColor="#22d3ee" />
				</linearGradient>
			</defs>
			<path d="M16 2 L30 28 H2 Z" fill="url(#alchemy-logo)" />
			<path d="M16 12 L23 25 H9 Z" fill="currentColor" fillOpacity="0.85" />
		</svg>
	);
}

export function Logo({ className }: { className?: string }) {
	return (
		<span
			className={cn(
				"flex items-center gap-2 font-semibold tracking-tight",
				className
			)}
		>
			<LogoMark className="text-background" />
			<span>Alchemy</span>
		</span>
	);
}
