import {
	LEGAL_DOCUMENT_LIST,
	LEGAL_TEMPLATE_BANNER,
} from "@alchemy/shared/legal";
import { cn } from "@alchemy/ui/lib/utils";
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
			className="flex items-start gap-3 rounded-md border px-4 py-3 text-sm"
			role="note"
		>
			<span
				aria-hidden
				className="mt-1.5 size-1.5 shrink-0 rounded-full bg-warning"
			/>
			<div className="grid gap-1">
				<p>{LEGAL_TEMPLATE_BANNER}</p>
				{missing.length > 0 ? (
					<p className="text-[13px] text-muted-foreground">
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
		<div className="mt-3 overflow-x-auto">
			<table className="w-full text-left text-sm">
				<caption className="sr-only">Data processors</caption>
				<thead className="border-b text-[13px] text-muted-foreground">
					<tr>
						<th className="py-2 pr-4 font-normal" scope="col">
							Processor
						</th>
						<th className="py-2 font-normal" scope="col">
							Purpose
						</th>
					</tr>
				</thead>
				<tbody className="divide-y">
					{processors.map((processor) => (
						<tr key={processor.name}>
							<td className="py-2 pr-4">{processor.name}</td>
							<td className="py-2 text-muted-foreground">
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
			<div className="mx-auto w-full max-w-6xl px-4 py-12 sm:px-6 sm:py-16">
				<div className="max-w-3xl">
					<nav aria-label="Legal documents" className="mb-8">
						<ul className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
							{LEGAL_DOCUMENT_LIST.map((doc) => (
								<li key={doc.id}>
									<Link
										aria-current={doc.id === view.id ? "page" : undefined}
										className={cn(
											"inline-flex rounded-sm text-muted-foreground underline-offset-[6px] transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
											doc.id === view.id && "text-foreground underline"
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
							<h1 className="font-semibold text-3xl tracking-[-0.03em]">
								{view.title}
							</h1>
							<p className="mt-2 text-muted-foreground">{view.summary}</p>
							<p className="mt-2 text-[13px] text-muted-foreground">
								Version {view.version}
							</p>
						</header>
						<div className="mt-8 grid gap-8">
							{view.sections.map((section) => (
								<section key={section.heading}>
									<h2 className="font-semibold text-base">{section.heading}</h2>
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
			</div>
			<SiteFooter />
		</>
	);
}
