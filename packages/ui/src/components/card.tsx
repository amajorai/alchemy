import { cn } from "@alchemy/ui/lib/utils";
import type * as React from "react";

/**
 * Quiet surface. `default` is a single hairline box on the surface colour;
 * `plain` drops the box entirely (no border, background or inset) so a
 * section can sit directly on the page — use it for anything nested inside
 * another bordered region so borders never stack.
 */
function Card({
	className,
	size = "default",
	variant = "default",
	...props
}: React.ComponentProps<"div"> & {
	size?: "default" | "sm";
	variant?: "default" | "plain";
}) {
	return (
		<div
			className={cn(
				"group/card flex flex-col gap-(--card-spacing) overflow-hidden rounded-md border bg-card py-(--card-spacing) text-card-foreground text-sm [--card-spacing:--spacing(5)] has-[>img:first-child]:pt-0 has-data-[slot=card-footer]:pb-0 data-[size=sm]:has-data-[slot=card-footer]:pb-0 data-[size=sm]:[--card-spacing:--spacing(4)] *:[img:first-child]:rounded-none *:[img:last-child]:rounded-none",
				"data-[variant=plain]:overflow-visible data-[variant=plain]:rounded-none data-[variant=plain]:border-0 data-[variant=plain]:bg-transparent data-[variant=plain]:py-0",
				className
			)}
			data-size={size}
			data-slot="card"
			data-variant={variant}
			{...props}
		/>
	);
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			className={cn(
				"group/card-header @container/card-header grid auto-rows-min items-start gap-1 rounded-none px-(--card-spacing) has-data-[slot=card-action]:grid-cols-[1fr_auto] has-data-[slot=card-description]:grid-rows-[auto_auto] group-data-[variant=plain]/card:px-0 [.border-b]:pb-(--card-spacing)",
				className
			)}
			data-slot="card-header"
			{...props}
		/>
	);
}

function CardTitle({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			className={cn(
				"cn-font-heading font-medium text-[15px] tracking-tight group-data-[size=sm]/card:text-sm",
				className
			)}
			data-slot="card-title"
			{...props}
		/>
	);
}

function CardDescription({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			className={cn("text-muted-foreground text-sm", className)}
			data-slot="card-description"
			{...props}
		/>
	);
}

function CardAction({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			className={cn(
				"col-start-2 row-span-2 row-start-1 self-start justify-self-end",
				className
			)}
			data-slot="card-action"
			{...props}
		/>
	);
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			className={cn(
				"px-(--card-spacing) group-data-[variant=plain]/card:px-0",
				className
			)}
			data-slot="card-content"
			{...props}
		/>
	);
}

function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			className={cn(
				"flex items-center rounded-none px-(--card-spacing) pb-(--card-spacing) group-data-[variant=plain]/card:px-0 group-data-[variant=plain]/card:pb-0",
				className
			)}
			data-slot="card-footer"
			{...props}
		/>
	);
}

export {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
};
