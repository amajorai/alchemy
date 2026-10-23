import { cn } from "@alchemy/ui/lib/utils";

/** Alchemical "air" glyph: a triangle crossed by a bar. Monochrome, uses currentColor. */
export function LogoMark({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden
			className={cn("size-5", className)}
			fill="none"
			viewBox="0 0 24 24"
			xmlns="http://www.w3.org/2000/svg"
		>
			<path
				d="M12 3 L21.5 20 H2.5 Z"
				stroke="currentColor"
				strokeLinejoin="round"
				strokeWidth="2"
			/>
			<path d="M7.4 14.2 H16.6" stroke="currentColor" strokeWidth="2" />
		</svg>
	);
}

export function Logo({ className }: { className?: string }) {
	return (
		<span
			className={cn(
				"flex items-center gap-2 font-semibold text-[15px] tracking-[-0.02em]",
				className
			)}
		>
			<LogoMark />
			<span>Alchemy</span>
		</span>
	);
}
