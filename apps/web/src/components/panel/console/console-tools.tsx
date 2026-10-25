"use client";

import type { GameId } from "@alchemy/shared/games";
import { Button } from "@alchemy/ui/components/button";
import { Input } from "@alchemy/ui/components/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { ChevronDown, ChevronUp, Regex, Search, X } from "lucide-react";
import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";

import {
	advanceConsoleTotal,
	type ConsoleSearchOptions,
	consoleSearchMatcher,
	filterConsoleEntries,
	isValidConsoleSearch,
	searchStatusText,
} from "@/lib/panel/console";
import {
	CONSOLE_FILTER_LABELS,
	CONSOLE_FILTERS,
	type ConsoleFilter,
} from "@/lib/panel/game-helpers";
import type { ConsoleListener } from "@/lib/panel/use-server-socket";

import type { ConsoleSearchResults } from "./xterm-view";

function filterLabel(value: ConsoleFilter): string {
	return CONSOLE_FILTER_LABELS[value];
}

function isConsoleFilter(value: unknown): value is ConsoleFilter {
	return (
		typeof value === "string" &&
		(CONSOLE_FILTERS as readonly string[]).includes(value)
	);
}

/** Level filter select of the console toolbar (v7 P5). */
export function ConsoleFilterSelect({
	value,
	onChange,
}: {
	value: ConsoleFilter;
	onChange: (value: ConsoleFilter) => void;
}) {
	const onValueChange = useCallback(
		(next: unknown) => {
			if (isConsoleFilter(next)) {
				onChange(next);
			}
		},
		[onChange]
	);
	return (
		<Select onValueChange={onValueChange} value={value}>
			<SelectTrigger
				aria-label="Filter console"
				className="h-8 border-transparent text-xs hover:bg-accent"
				size="sm"
			>
				<SelectValue>{filterLabel}</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{CONSOLE_FILTERS.map((item) => (
					<SelectItem key={item} value={item}>
						{CONSOLE_FILTER_LABELS[item]}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export interface ConsoleSearchState extends ConsoleSearchOptions {
	term: string;
}

/** Ctrl/Cmd+F search bar: next/previous, match count, case and regex toggles. */
export function ConsoleSearchBar({
	state,
	onChange,
	onNext,
	onPrevious,
	onClose,
	results,
	plainCount,
	focusRequest,
}: {
	/** Bumped on every Ctrl/Cmd+F or Search click: focuses and selects the term. */
	focusRequest: number;
	state: ConsoleSearchState;
	onChange: (state: ConsoleSearchState) => void;
	onNext: () => void;
	onPrevious: () => void;
	onClose: () => void;
	results: ConsoleSearchResults | null;
	/** Matching lines in the plain-text views; null while xterm searches. */
	plainCount: number | null;
}) {
	const inputRef = useRef<HTMLInputElement>(null);
	const statusId = useId();
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-focus on each request.
	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, [focusRequest]);
	const valid = isValidConsoleSearch(state.term, state);
	const onInput = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			onChange({ ...state, term: event.target.value }),
		[onChange, state]
	);
	const toggleCase = useCallback(
		() => onChange({ ...state, caseSensitive: !state.caseSensitive }),
		[onChange, state]
	);
	const toggleRegex = useCallback(
		() => onChange({ ...state, regex: !state.regex }),
		[onChange, state]
	);
	const onKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLInputElement>) => {
			if (event.key === "Escape") {
				event.preventDefault();
				onClose();
			} else if (event.key === "Enter") {
				event.preventDefault();
				if (event.shiftKey) {
					onPrevious();
				} else {
					onNext();
				}
			}
		},
		[onClose, onNext, onPrevious]
	);
	const navigable = plainCount === null && valid && state.term !== "";
	return (
		<search
			aria-label="Search the console"
			className="flex flex-wrap items-center gap-1.5 border-b px-3 py-1.5"
		>
			<div className="relative min-w-40 flex-1">
				<Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
				<Input
					aria-describedby={statusId}
					aria-invalid={!valid}
					aria-keyshortcuts="Enter Shift+Enter Escape"
					aria-label="Search console"
					autoCapitalize="off"
					autoComplete="off"
					autoCorrect="off"
					className="h-7 pl-7 font-mono text-xs"
					maxLength={200}
					onChange={onInput}
					onKeyDown={onKeyDown}
					placeholder="Search"
					ref={inputRef}
					spellCheck={false}
					value={state.term}
				/>
			</div>
			<span
				aria-live="polite"
				className="min-w-20 text-muted-foreground text-xs tabular-nums"
				id={statusId}
				role="status"
			>
				{searchStatusText(state.term, valid, results, plainCount)}
			</span>
			<Button
				aria-label="Match case"
				aria-pressed={state.caseSensitive}
				onClick={toggleCase}
				size="icon-xs"
				title="Match case"
				variant={state.caseSensitive ? "secondary" : "ghost"}
			>
				<span aria-hidden className="font-mono text-[11px]">
					Aa
				</span>
			</Button>
			<Button
				aria-label="Regular expression"
				aria-pressed={state.regex}
				onClick={toggleRegex}
				size="icon-xs"
				title="Regular expression"
				variant={state.regex ? "secondary" : "ghost"}
			>
				<Regex />
			</Button>
			<Button
				aria-label="Previous match"
				disabled={!navigable}
				onClick={onPrevious}
				size="icon-xs"
				variant="ghost"
			>
				<ChevronUp />
			</Button>
			<Button
				aria-label="Next match"
				disabled={!navigable}
				onClick={onNext}
				size="icon-xs"
				variant="ghost"
			>
				<ChevronDown />
			</Button>
			<Button
				aria-label="Close search"
				onClick={onClose}
				size="icon-xs"
				variant="ghost"
			>
				<X />
			</Button>
		</search>
	);
}

interface ConsoleSnapshot {
	/** Absolute stream position of `lines[0]` (see {@link advanceConsoleTotal}). */
	base: number;
	lines: string[];
}

/** Batches console events into one snapshot per animation frame. */
function useConsoleSnapshot(
	subscribe: (listener: ConsoleListener) => () => void,
	getLines: () => string[]
): ConsoleSnapshot {
	const [snapshot, setSnapshot] = useState<ConsoleSnapshot>({
		base: 0,
		lines: [],
	});
	useEffect(() => {
		let frame = 0;
		let total = 0;
		const take = () => {
			const buffer = getLines();
			setSnapshot({
				base: Math.max(0, total - buffer.length),
				lines: [...buffer],
			});
		};
		const unsubscribe = subscribe((event) => {
			total = advanceConsoleTotal(total, event);
			if (frame) {
				return;
			}
			frame = window.requestAnimationFrame(() => {
				frame = 0;
				take();
			});
		});
		total = Math.max(total, getLines().length);
		take();
		return () => {
			window.cancelAnimationFrame(frame);
			unsubscribe();
		};
	}, [getLines, subscribe]);
	return snapshot;
}

/**
 * Plain-text console view for a level filter or a search in screen-reader
 * mode: stripped lines that match, newest last, as a polite log.
 */
export function FilteredLog({
	gameId,
	filter,
	search,
	subscribe,
	getLines,
	onCount,
}: {
	gameId: GameId;
	filter: ConsoleFilter;
	search: ConsoleSearchState | null;
	subscribe: (listener: ConsoleListener) => () => void;
	getLines: () => string[];
	onCount: (count: number) => void;
}) {
	const { base, lines } = useConsoleSnapshot(subscribe, getLines);
	const matcher = useMemo(
		() => (search ? consoleSearchMatcher(search.term, search) : null),
		[search]
	);
	const visible = useMemo(
		() => filterConsoleEntries(lines, gameId, filter, matcher, base),
		[base, filter, gameId, lines, matcher]
	);
	useEffect(() => {
		onCount(visible.length);
	}, [onCount, visible.length]);
	const listRef = useRef<HTMLOListElement>(null);
	// Follow the newest line by scrolling the log itself, never the page.
	// biome-ignore lint/correctness/useExhaustiveDependencies: follow the newest line.
	useEffect(() => {
		const list = listRef.current;
		if (list) {
			list.scrollTop = list.scrollHeight;
		}
	}, [visible]);
	return (
		<ol
			aria-label={`Server console output, ${CONSOLE_FILTER_LABELS[filter].toLowerCase()}`}
			aria-live="polite"
			aria-relevant="additions"
			className="h-[55vh] min-h-72 w-full overflow-y-auto bg-black p-3 font-mono text-neutral-200 text-xs leading-relaxed sm:text-[13px]"
			ref={listRef}
			role="log"
		>
			{visible.length === 0 ? (
				<li className="text-neutral-500">No matching console lines.</li>
			) : null}
			{visible.map((entry) => (
				<li
					className="whitespace-pre-wrap break-words"
					// Absolute stream position: an evicted line's node leaves at the
					// head and a new one is added at the tail (announced as an addition).
					key={entry.id}
				>
					{entry.text}
				</li>
			))}
		</ol>
	);
}
