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
			className={cn(
				"mx-auto w-full max-w-6xl px-4 py-16 sm:px-6 sm:py-20",
				className
			)}
			id={id}
		>
			{children}
		</section>
	);
}

export function SectionHeading({
	title,
	description,
	align = "left",
	className,
	as: Heading = "h2",
}: {
	/** Heading element; "h1" when the heading is the page's title. */
	as?: "h1" | "h2";
	title: React.ReactNode;
	description?: React.ReactNode;
	align?: "left" | "center";
	className?: string;
}) {
	return (
		<div
			className={cn(
				"mb-10 max-w-2xl",
				align === "center" && "mx-auto text-center",
				className
			)}
		>
			<Heading
				className={cn(
					"font-semibold tracking-[-0.03em]",
					Heading === "h1"
						? "text-4xl sm:text-5xl sm:leading-[1.05]"
						: "text-2xl sm:text-3xl"
				)}
			>
				{title}
			</Heading>
			{description ? (
				<p className="mt-3 text-base text-muted-foreground">{description}</p>
			) : null}
		</div>
	);
}
