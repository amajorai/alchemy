"use client";

import {
	type InstalledMod,
	type ModSearchHit,
	type ModSort,
	type ModTarget,
	type ModVersion,
	type PluginSource,
	pluginSourcesFor,
} from "@alchemy/shared/mods";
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@alchemy/ui/components/tabs";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
	ChevronLeft,
	ChevronRight,
	Download,
	Heart,
	Layers,
	Loader2,
	Package,
	Search,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	formatCount,
	installedProjectKeys,
	PLUGIN_SOURCE_LABELS,
	projectKey,
	projectPageUrl,
} from "@/lib/panel/mods";
import { panelKeys } from "@/lib/panel/queries";

import { usePanel } from "../panel-context";
import { VersionDialog } from "./version-dialog";

const PAGE_SIZE = 20;
const DEBOUNCE_MS = 300;

const SORT_LABELS: Record<ModSort, string> = {
	downloads: "Most downloaded",
	follows: "Most followed",
	newest: "Newest",
	relevance: "Relevance",
	updated: "Recently updated",
};
const SORTS = Object.keys(SORT_LABELS) as ModSort[];

function sortLabel(value: ModSort): string {
	return SORT_LABELS[value] ?? value;
}

function useDebounced<T>(value: T, delayMs: number): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const timer = window.setTimeout(() => setDebounced(value), delayMs);
		return () => window.clearTimeout(timer);
	}, [delayMs, value]);
	return debounced;
}

function ProjectIcon({ hit }: { hit: ModSearchHit }) {
	if (hit.iconUrl) {
		return (
			// biome-ignore lint/performance/noImgElement: Modrinth CDN icons aren't a configured next/image host.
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

function ResultCard({
	hit,
	target,
	installed,
	installing,
	onInstall,
	onVersions,
}: {
	hit: ModSearchHit;
	target: ModTarget;
	installed: boolean;
	installing: boolean;
	onInstall: (hit: ModSearchHit) => void;
	onVersions: (hit: ModSearchHit) => void;
}) {
	const install = useCallback(() => onInstall(hit), [hit, onInstall]);
	const versions = useCallback(() => onVersions(hit), [hit, onVersions]);
	const loaders = new Set(target.loaders);
	const categories = hit.categories
		.filter((category) => !loaders.has(category))
		.slice(0, 3);
	return (
		<li className="flex flex-col gap-3 rounded-xl border p-4 transition-colors hover:border-foreground/25">
			<div className="flex gap-3">
				<ProjectIcon hit={hit} />
				<div className="min-w-0 flex-1">
					<p className="flex items-center gap-2 truncate font-medium text-sm">
						<a
							className="truncate hover:underline"
							href={projectPageUrl(hit)}
							rel="noopener noreferrer"
							target="_blank"
						>
							{hit.title}
						</a>
						{installed ? <Badge variant="secondary">Installed</Badge> : null}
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
				{hit.follows > 0 ? (
					<span className="inline-flex items-center gap-1">
						<Heart className="size-3" />
						{formatCount(hit.follows)}
					</span>
				) : null}
				{categories.map((category) => (
					<Badge className="capitalize" key={category} variant="outline">
						{category}
					</Badge>
				))}
			</div>
			<div className="flex gap-1.5">
				<Button
					className="flex-1"
					disabled={installing}
					onClick={install}
					size="sm"
					variant={installed ? "outline" : "default"}
				>
					{installing ? <Loader2 className="animate-spin" /> : <Download />}
					{installed ? "Reinstall latest" : "Install"}
				</Button>
				<Button onClick={versions} size="sm" variant="outline">
					<Layers /> Versions
				</Button>
			</div>
		</li>
	);
}

/** Modrinth search filtered to the server's loader and Minecraft version (F4). */
export function ModSearch({
	target,
	installed,
	installingProjectId,
	onInstall,
}: {
	target: ModTarget;
	installed: InstalledMod[];
	installingProjectId: string | null;
	onInstall: (hit: ModSearchHit, version?: ModVersion) => void;
}) {
	const { server } = usePanel();
	const [text, setText] = useState("");
	const [sort, setSort] = useState<ModSort>("relevance");
	const sources = pluginSourcesFor(target);
	const [source, setSource] = useState<PluginSource>("modrinth");
	const [offset, setOffset] = useState(0);
	const [versionsFor, setVersionsFor] = useState<ModSearchHit | null>(null);
	const query = useDebounced(text.trim(), DEBOUNCE_MS);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a new query, sort or source starts at page 1.
	useEffect(() => {
		setOffset(0);
	}, [query, sort, source]);

	const search = useQuery({
		placeholderData: keepPreviousData,
		queryFn: () =>
			api.mods.search(server.id, {
				limit: PAGE_SIZE,
				offset,
				query,
				sort,
				source,
			}),
		queryKey: panelKeys.modSearch(server.id, { offset, query, sort, source }),
		staleTime: 60_000,
	});

	const installedProjects = useMemo(
		() => installedProjectKeys(installed),
		[installed]
	);
	const installedVersions = useMemo(
		() =>
			new Set(
				installed.flatMap((mod) =>
					mod.modrinth ? [mod.modrinth.versionId] : []
				)
			),
		[installed]
	);

	const onText = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setText(event.target.value),
		[]
	);
	const onSource = useCallback((value: unknown) => {
		if (value === "modrinth" || value === "hangar" || value === "spiget") {
			setSource(value);
		}
	}, []);
	const onSort = useCallback((value: ModSort | null) => {
		if (value) {
			setSort(value);
		}
	}, []);
	const prev = useCallback(
		() => setOffset((current) => Math.max(0, current - PAGE_SIZE)),
		[]
	);
	const next = useCallback(
		() => setOffset((current) => current + PAGE_SIZE),
		[]
	);
	const quickInstall = useCallback(
		(hit: ModSearchHit) => onInstall(hit),
		[onInstall]
	);
	const closeVersions = useCallback(() => setVersionsFor(null), []);
	const installVersion = useCallback(
		(hit: ModSearchHit, version: ModVersion) => onInstall(hit, version),
		[onInstall]
	);

	const { data } = search;
	const total = data?.totalHits ?? 0;
	const page = Math.floor(offset / PAGE_SIZE) + 1;
	const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
	const kindLabel = target.kind === "plugin" ? "plugins" : "mods";

	let body: React.ReactNode;
	if (search.isPending) {
		body = (
			<div className="grid gap-3 md:grid-cols-2">
				{["a", "b", "c", "d"].map((k) => (
					<Skeleton className="h-40 rounded-xl" key={k} />
				))}
			</div>
		);
	} else if (search.isError) {
		body = (
			<p className="text-muted-foreground text-sm">
				Search failed: {errorMessage(search.error)}
			</p>
		);
	} else if (!data || data.hits.length === 0) {
		body = (
			<p className="py-8 text-center text-muted-foreground text-sm">
				No {kindLabel} match{query ? ` "${query}"` : ""}.
			</p>
		);
	} else {
		body = (
			<ul className="grid gap-3 md:grid-cols-2">
				{data.hits.map((hit) => (
					<ResultCard
						hit={hit}
						installed={installedProjects.has(projectKey(hit))}
						installing={installingProjectId === hit.projectId}
						key={hit.projectId}
						onInstall={quickInstall}
						onVersions={setVersionsFor}
						target={target}
					/>
				))}
			</ul>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Browse {kindLabel}</CardTitle>
				<CardDescription>
					From {PLUGIN_SOURCE_LABELS[source]}, filtered to{" "}
					{target.loaders.join(" / ")}
					{target.gameVersion ? ` for Minecraft ${target.gameVersion}` : ""}.
					Files install into{" "}
					<code className="font-mono">{target.directory}/</code>.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				{sources.length > 1 ? (
					<Tabs onValueChange={onSource} value={source}>
						<TabsList aria-label="Plugin source">
							{sources.map((item) => (
								<TabsTrigger key={item} value={item}>
									{PLUGIN_SOURCE_LABELS[item]}
								</TabsTrigger>
							))}
						</TabsList>
					</Tabs>
				) : null}
				<div className="flex flex-col gap-2 sm:flex-row">
					<div className="relative flex-1">
						<Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
						<Input
							aria-label={`Search ${kindLabel}`}
							className="pl-8"
							maxLength={100}
							onChange={onText}
							placeholder={`Search ${kindLabel}…`}
							type="search"
							value={text}
						/>
					</div>
					<Select
						disabled={source !== "modrinth"}
						onValueChange={onSort}
						value={source === "modrinth" ? sort : "relevance"}
					>
						<SelectTrigger aria-label="Sort by" className="w-full sm:w-48">
							<SelectValue>{sortLabel}</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{SORTS.map((item) => (
								<SelectItem key={item} value={item}>
									{SORT_LABELS[item]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				{body}
				{total > PAGE_SIZE ? (
					<div className="flex items-center justify-between text-muted-foreground text-xs">
						<span>
							{formatCount(total)} results · page {page} of {pages}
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
			</CardContent>
			<VersionDialog
				hit={versionsFor}
				installedVersionIds={installedVersions}
				installing={installingProjectId !== null}
				onClose={closeVersions}
				onInstall={installVersion}
			/>
		</Card>
	);
}
