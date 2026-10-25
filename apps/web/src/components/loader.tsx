import { Loader2 } from "lucide-react";

export default function Loader({ label = "Loading" }: { label?: string }) {
	return (
		<div
			className="flex h-full items-center justify-center pt-16"
			role="status"
		>
			<Loader2
				aria-hidden
				className="size-4 animate-spin text-muted-foreground"
			/>
			<span className="sr-only">{label}</span>
		</div>
	);
}
