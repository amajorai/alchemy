import { Plus } from "lucide-react";

export interface FaqItem {
	answer: React.ReactNode;
	question: string;
}

export function Faq({ items }: { items: FaqItem[] }) {
	return (
		<div className="divide-y border-y">
			{items.map((item) => (
				<details
					className="group [&_summary::-webkit-details-marker]:hidden"
					key={item.question}
				>
					<summary className="flex cursor-pointer list-none items-center justify-between gap-6 py-5 font-medium text-[15px] outline-none transition-colors hover:text-foreground focus-visible:underline">
						{item.question}
						<Plus className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-45" />
					</summary>
					<div className="max-w-3xl pb-6 text-muted-foreground text-sm leading-relaxed">
						{item.answer}
					</div>
				</details>
			))}
		</div>
	);
}
