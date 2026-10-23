import { ChevronDown } from "lucide-react";

export interface FaqItem {
	answer: React.ReactNode;
	question: string;
}

export function Faq({ items }: { items: FaqItem[] }) {
	return (
		<div className="mx-auto max-w-3xl divide-y border-y">
			{items.map((item) => (
				<details
					className="group py-1 [&_summary::-webkit-details-marker]:hidden"
					key={item.question}
				>
					<summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 font-medium text-base outline-none focus-visible:underline">
						{item.question}
						<ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
					</summary>
					<div className="pb-5 text-muted-foreground text-sm leading-relaxed">
						{item.answer}
					</div>
				</details>
			))}
		</div>
	);
}
