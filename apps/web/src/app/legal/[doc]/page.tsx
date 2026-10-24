import {
	LEGAL_DOCUMENT_LIST,
	LEGAL_TEMPLATE_BANNER,
} from "@alchemy/shared/legal";
import { cn } from "@alchemy/ui/lib/utils";
import { TriangleAlert } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { SiteFooter } from "@/components/site-footer";
import {
	type LegalPageView,
	legalConfig,
	legalPageView,
	parseLegalDocumentId,
} from "@/lib/legal";
import { routes } from "@/lib/routes";

export const dynamicParams = false;

export function generateStaticParams() {
	return LEGAL_DOCUMENT_LIST.map((doc) => ({ doc: doc.id }));
}

function viewFor(doc: string): LegalPageView | null {
	const id = parseLegalDocumentId(doc);
	if (!id) {
		return null;
	}
	return legalPageView(
		id,
		legalConfig(),
		process.env.NODE_ENV === "production"
	);
}

export async function generateMetadata({
	params,
}: {
	params: Promise<{ doc: string }>;
}): Promise<Metadata> {
	const view = viewFor((await params).doc);
	if (!view) {
		return {};
	}
	return {
		alternates: { canonical: routes.legal(view.id) },
		description: view.summary,
		title: view.title,
	};
}

function TemplateBanner({ missing }: { missing: string[] }) {
	return (
		<div
			className="flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-amber-700 text-sm dark:text-amber-300"
			role="note"
		>
			<TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
			<div className="grid gap-1">
				<p className="font-medium">{LEGAL_TEMPLATE_BANNER}</p>
				{missing.length > 0 ? (
					<p className="text-xs">
						Not configured yet: {missing.map((key) => `{{${key}}}`).join(", ")}.
					</p>
				) : null}
			</div>
		</div>
	);
}

function Processors({
	processors,
}: {
	processors: LegalPageView["processors"];
}) {
	return (
		<div className="mt-3 overflow-hidden rounded-lg border">
			<table className="w-full text-left text-sm">
				<caption className="sr-only">Data processors</caption>
				<thead className="bg-foreground/[0.03] text-muted-foreground text-xs">
					<tr>
						<th className="px-3 py-2 font-medium" scope="col">
							Processor
						</th>
						<th className="px-3 py-2 font-medium" scope="col">
							Purpose
						</th>
					</tr>
				</thead>
				<tbody className="divide-y">
					{processors.map((processor) => (
						<tr key={processor.name}>
							<td className="px-3 py-2">{processor.name}</td>
							<td className="px-3 py-2 text-muted-foreground">
								{processor.purpose}
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

export default async function LegalPage({
	params,
}: {
	params: Promise<{ doc: string }>;
}) {
	const view = viewFor((await params).doc);
	if (!view) {
		notFound();
	}
	return (
		<>
			<div className="mx-auto w-full max-w-3xl px-4 py-12 sm:px-6 sm:py-16">
				<nav aria-label="Legal documents" className="mb-8">
					<ul className="flex flex-wrap gap-1.5 text-[13px]">
						{LEGAL_DOCUMENT_LIST.map((doc) => (
							<li key={doc.id}>
								<Link
									aria-current={doc.id === view.id ? "page" : undefined}
									className={cn(
										"inline-flex rounded-full border px-3 py-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
										doc.id === view.id && "border-foreground text-foreground"
									)}
									href={routes.legal(doc.id)}
								>
									{doc.title}
								</Link>
							</li>
						))}
					</ul>
				</nav>
				{view.banner ? <TemplateBanner missing={view.missing} /> : null}
				<article className="mt-8">
					<header className="border-b pb-6">
						<h1 className="font-semibold text-3xl tracking-[-0.04em]">
							{view.title}
						</h1>
						<p className="mt-2 text-muted-foreground">{view.summary}</p>
						<p className="mt-3 font-mono text-muted-foreground text-xs">
							Version {view.version}
						</p>
					</header>
					<div className="mt-8 grid gap-8">
						{view.sections.map((section) => (
							<section key={section.heading}>
								<h2 className="font-semibold text-lg tracking-[-0.02em]">
									{section.heading}
								</h2>
								{section.paragraphs?.map((text) => (
									<p
										className="mt-3 text-muted-foreground text-sm leading-relaxed"
										key={text}
									>
										{text}
									</p>
								))}
								{section.items ? (
									<ul className="mt-3 list-disc space-y-1.5 pl-5 text-muted-foreground text-sm leading-relaxed">
										{section.items.map((item) => (
											<li key={item}>{item}</li>
										))}
									</ul>
								) : null}
								{section.processors ? (
									<Processors processors={view.processors} />
								) : null}
							</section>
						))}
					</div>
				</article>
			</div>
			<SiteFooter />
		</>
	);
}
