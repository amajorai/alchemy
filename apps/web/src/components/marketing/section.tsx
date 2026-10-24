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
				"mx-auto w-full max-w-6xl px-4 py-20 sm:px-6 sm:py-28",
				className
			)}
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
	align = "left",
	className,
	as: Heading = "h2",
}: {
	/** Heading element; "h1" when the heading is the page's title. */
	as?: "h1" | "h2";
	eyebrow?: string;
	title: React.ReactNode;
	description?: React.ReactNode;
	align?: "left" | "center";
	className?: string;
}) {
	return (
		<div
			className={cn(
				"mb-12 max-w-2xl",
				align === "center" && "mx-auto text-center",
				className
			)}
		>
			{eyebrow ? <p className="label-caps mb-4">{eyebrow}</p> : null}
			<Heading className="text-balance font-semibold text-3xl tracking-[-0.035em] sm:text-[40px] sm:leading-[1.1]">
				{title}
			</Heading>
			{description ? (
				<p className="mt-4 text-balance text-base text-muted-foreground leading-relaxed">
					{description}
				</p>
			) : null}
		</div>
	);
}
