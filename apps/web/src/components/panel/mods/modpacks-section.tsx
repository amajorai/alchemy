"use client";

import type { ModpackHit, ModpackSource } from "@alchemy/shared/modpacks";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Input } from "@alchemy/ui/components/input";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@alchemy/ui/components/tabs";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
	ChevronLeft,
	ChevronRight,
	Download,
	Package,
	PackageOpen,
	Search,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	currentModpack,
	MODPACK_SOURCE_LABELS,
	modpackSources,
} from "@/lib/panel/modpacks";
import { formatCount } from "@/lib/panel/mods";
import { panelKeys } from "@/lib/panel/queries";
import { useFeatures } from "@/lib/use-billing";

import { usePanel } from "../panel-context";
import { ModpackInstallDialog } from "./modpack-install-dialog";

const PAGE_SIZE = 12;
const DEBOUNCE_MS = 300;

function useDebounced<T>(value: T, delayMs: number): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const timer = window.setTimeout(() => setDebounced(value), delayMs);
		return () => window.clearTimeout(timer);
	}, [delayMs, value]);
	return debounced;
}

function PackIcon({ hit }: { hit: ModpackHit }) {
	if (hit.iconUrl) {
		return (
			// biome-ignore lint/performance/noImgElement: pack icons come from several CDNs that aren't next/image hosts.
			<img
				alt=""
				className="size-12 shrink-0 rounded-lg border object-cover"
				height={48}
				loading="lazy"
				src={hit.iconUrl}
				width={48}
			/>
		);
	}
	return (
		<span className="flex size-12 shrink-0 items-center justify-center rounded-lg border text-muted-foreground">
			<Package className="size-5" />
		</span>
	);
}

function PackCard({
	hit,
	current,
	onInstall,
}: {
	hit: ModpackHit;
	current: boolean;
	onInstall: (hit: ModpackHit) => void;
}) {
	const install = useCallback(() => onInstall(hit), [hit, onInstall]);
	return (
		<li className="flex flex-col gap-3 rounded-xl border p-4 transition-colors hover:border-foreground/25">
			<div className="flex gap-3">
				<PackIcon hit={hit} />
				<div className="min-w-0 flex-1">
					<p className="flex items-center gap-2 truncate font-medium text-sm">
						<a
							className="truncate hover:underline"
							href={hit.pageUrl}
							rel="noopener noreferrer"
							target="_blank"
						>
							{hit.title}
						</a>
						{current ? <Badge variant="secondary">Installed</Badge> : null}
					</p>
					<p className="truncate text-muted-foreground text-xs">
						by {hit.author}
					</p>
					<p className="mt-1 line-clamp-2 text-muted-foreground text-xs">
						{hit.description}
					</p>
				</div>
			</div>
			<div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
				<span className="inline-flex items-center gap-1">
					<Download className="size-3" />
					{formatCount(hit.downloads)}
				</span>
				{hit.gameVersions[0] ? (
					<Badge variant="outline">{hit.gameVersions[0]}</Badge>
				) : null}
				{hit.loaders.slice(0, 2).map((loader) => (
					<Badge className="capitalize" key={loader} variant="outline">
						{loader}
					</Badge>
				))}
				{hit.minMemoryMb ? (
					<span>min {Math.round(hit.minMemoryMb / 1024)} GB</span>
				) : null}
			</div>
			<Button
				onClick={install}
				size="sm"
				variant={current ? "outline" : "default"}
			>
				<PackageOpen /> {current ? "Reinstall" : "Install"}
			</Button>
		</li>
	);
}

/** One-click modpacks (v4 F6): Modrinth, FTB and CurseForge (when configured). */
export function ModpacksSection() {
	const { server, game, can } = usePanel();
	const features = useFeatures();
	const sources = modpackSources(features);
	const [source, setSource] = useState<ModpackSource>("modrinth");
	const [text, setText] = useState("");
	const [offset, setOffset] = useState(0);
	const [installing, setInstalling] = useState<ModpackHit | null>(null);
	const query = useDebounced(text.trim(), DEBOUNCE_MS);
	const current = currentModpack(game, server.variables);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a new query or source starts at page 1.
	useEffect(() => {
		setOffset(0);
	}, [query, source]);

	const search = useQuery({
		placeholderData: keepPreviousData,
		queryFn: () =>
			api.modpacks.search(server.id, {
				limit: PAGE_SIZE,
				offset,
				query,
				source,
			}),
		queryKey: panelKeys.modpackSearch(server.id, { offset, query, source }),
		retry: (count, error) =>
			!(error instanceof ApiRequestError && error.status === 404) && count < 2,
		staleTime: 5 * 60_000,
	});

	const onSource = useCallback((value: unknown) => {
		if (value === "modrinth" || value === "curseforge" || value === "ftb") {
			setSource(value);
		}
	}, []);
	const onText = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setText(event.target.value),
		[]
	);
	const prev = useCallback(
		() => setOffset((value) => Math.max(0, value - PAGE_SIZE)),
		[]
	);
	const next = useCallback(() => setOffset((value) => value + PAGE_SIZE), []);
	const closeInstall = useCallback(() => setInstalling(null), []);

	// Older APIs have no modpack search: keep the variables card only.
	if (search.error instanceof ApiRequestError && search.error.status === 404) {
		return null;
	}
	const total = search.data?.totalHits ?? 0;
	const page = Math.floor(offset / PAGE_SIZE) + 1;
	const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

	let body: React.ReactNode;
	if (search.isPending) {
		body = (
			<div className="grid gap-3 md:grid-cols-2">
				{["a", "b", "c", "d"].map((key) => (
					<Skeleton className="h-44 rounded-xl" key={key} />
				))}
			</div>
		);
	} else if (search.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Search failed: {errorMessage(search.error)}
			</p>
		);
	} else if (!search.data || search.data.hits.length === 0) {
		body = (
			<p className="py-8 text-center text-muted-foreground text-sm">
				No modpacks match{query ? ` "${query}"` : ""}.
			</p>
		);
	} else {
		body = (
			<ul className="grid gap-3 md:grid-cols-2">
				{search.data.hits.map((hit) => (
					<PackCard
						current={
							current?.source === hit.source &&
							(current.packId === hit.packId || current.packId === hit.slug)
						}
						hit={hit}
						key={`${hit.source}:${hit.packId}`}
						onInstall={setInstalling}
					/>
				))}
			</ul>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Modpacks</CardTitle>
				<CardDescription>
					{current
						? `Running ${current.packId} from ${MODPACK_SOURCE_LABELS[current.source]}. Installing another pack replaces it.`
						: "Install a whole pack in one click. The server is backed up first."}
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				<Tabs onValueChange={onSource} value={source}>
					<TabsList aria-label="Modpack source">
						{sources.map((item) => (
							<TabsTrigger key={item} value={item}>
								{MODPACK_SOURCE_LABELS[item]}
							</TabsTrigger>
						))}
					</TabsList>
				</Tabs>
				<div className="relative">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
					<Input
						aria-label="Search modpacks"
						className="pl-8"
						maxLength={100}
						onChange={onText}
						placeholder={`Search ${MODPACK_SOURCE_LABELS[source]} modpacks…`}
						type="search"
						value={text}
					/>
				</div>
				{body}
				{total > PAGE_SIZE ? (
					<div className="flex items-center justify-between text-muted-foreground text-xs">
						<span>
							{formatCount(total)} packs · page {page} of {pages}
						</span>
						<div className="flex gap-1">
							<Button
								aria-label="Previous page"
								disabled={offset === 0 || search.isFetching}
								onClick={prev}
								size="icon-sm"
								variant="outline"
							>
								<ChevronLeft />
							</Button>
							<Button
								aria-label="Next page"
								disabled={page >= pages || search.isFetching}
								onClick={next}
								size="icon-sm"
								variant="outline"
							>
								<ChevronRight />
							</Button>
						</div>
					</div>
				) : null}
				{can("power") ? null : (
					<p className="text-muted-foreground text-xs">
						Installing a modpack restarts the server and needs the Power
						permission.
					</p>
				)}
			</CardContent>
			<ModpackInstallDialog hit={installing} onClose={closeInstall} />
		</Card>
	);
}
