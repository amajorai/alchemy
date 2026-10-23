import { cn } from "@alchemy/ui/lib/utils";

export function Section({
	id,
	className,
	children,
}: {
	id?: string;
	className?: string;
	children: React.ReactNode;
}) {
	return (
		<section
			className={cn("mx-auto w-full max-w-7xl px-4 py-20 sm:py-24", className)}
			id={id}
		>
			{children}
		</section>
	);
}

export function SectionHeading({
	eyebrow,
	title,
	description,
	className,
}: {
	eyebrow?: string;
	title: React.ReactNode;
	description?: React.ReactNode;
	className?: string;
}) {
	return (
		<div className={cn("mx-auto mb-12 max-w-2xl text-center", className)}>
			{eyebrow ? (
				<p className="mb-3 font-mono text-violet-500 text-xs uppercase tracking-[0.2em] dark:text-violet-400">
					{eyebrow}
				</p>
			) : null}
			<h2 className="text-balance font-semibold text-3xl tracking-tight sm:text-4xl">
				{title}
			</h2>
			{description ? (
				<p className="mt-4 text-balance text-base text-muted-foreground">
					{description}
				</p>
			) : null}
		</div>
	);
}
