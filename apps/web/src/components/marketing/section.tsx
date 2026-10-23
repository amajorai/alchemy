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
				"mx-auto w-full max-w-6xl scroll-mt-16 px-4 py-20 sm:px-6 sm:py-28",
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
}: {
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
			<h2 className="text-balance font-semibold text-3xl tracking-[-0.035em] sm:text-[40px] sm:leading-[1.1]">
				{title}
			</h2>
			{description ? (
				<p className="mt-4 text-balance text-base text-muted-foreground leading-relaxed">
					{description}
				</p>
			) : null}
		</div>
	);
}
