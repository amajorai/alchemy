"use client";

import "@xterm/xterm/css/xterm.css";

import { FitAddon } from "@xterm/addon-fit";
import { type ISearchOptions, SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";

import {
	CONSOLE_BUFFER_LINES,
	type ConsoleListener,
} from "@/lib/panel/use-server-socket";

const NEWLINES = /\r?\n/g;
/** ESC c — full terminal reset (clears screen and scrollback). */
const FULL_RESET = "\u001bc";

const THEME = {
	background: "#000000",
	black: "#171717",
	blue: "#60a5fa",
	brightBlack: "#525252",
	brightBlue: "#93c5fd",
	brightCyan: "#67e8f9",
	brightGreen: "#86efac",
	brightMagenta: "#f0abfc",
	brightRed: "#fca5a5",
	brightWhite: "#fafafa",
	brightYellow: "#fde68a",
	cursor: "#ffffff",
	cursorAccent: "#000000",
	cyan: "#22d3ee",
	foreground: "#e5e5e5",
	green: "#4ade80",
	magenta: "#e879f9",
	red: "#f87171",
	selectionBackground: "rgba(255, 255, 255, 0.2)",
	white: "#e5e5e5",
	yellow: "#facc15",
};

/**
 * Search highlights (v7 P5), from the same palette as THEME. xterm needs
 * `#RRGGBB` colors here (no alpha).
 */
const SEARCH_DECORATIONS: NonNullable<ISearchOptions["decorations"]> = {
	activeMatchBackground: "#854d0e",
	activeMatchBorder: THEME.yellow,
	activeMatchColorOverviewRuler: THEME.yellow,
	matchBackground: "#404040",
	matchBorder: THEME.brightBlack,
	matchOverviewRuler: THEME.brightBlack,
};

/** Search options of the console search bar. */
export interface ConsoleSearchQuery {
	caseSensitive: boolean;
	regex: boolean;
	term: string;
}

export interface ConsoleSearchResults {
	/** Matches in the buffer (0 when none; capped by the addon's highlight limit). */
	count: number;
	/** 0-based index of the active match; -1 when none is active. */
	index: number;
}

/** Imperative search handle the console tab drives (Ctrl/Cmd+F bar). */
export interface ConsoleSearchController {
	clear: () => void;
	/** `incremental` keeps the current match while typing extends it. */
	findNext: (query: ConsoleSearchQuery, incremental?: boolean) => boolean;
	findPrevious: (query: ConsoleSearchQuery) => boolean;
	onResults: (listener: (results: ConsoleSearchResults) => void) => () => void;
}

function searchOptions(
	query: ConsoleSearchQuery,
	incremental: boolean
): ISearchOptions {
	return {
		caseSensitive: query.caseSensitive,
		decorations: SEARCH_DECORATIONS,
		incremental,
		regex: query.regex,
	};
}

function toTerminalText(lines: string[]): string {
	return lines.map((line) => `${line.replace(NEWLINES, "\r\n")}\r\n`).join("");
}

export interface XtermViewProps {
	className?: string;
	/** Receives the search handle once the terminal is open (null on unmount). */
	onSearchReady?: (search: ConsoleSearchController | null) => void;
	/** Subscribe to console events (from the shared panel socket). */
	subscribe: (listener: ConsoleListener) => () => void;
}

/**
 * xterm.js view of the game console. Rendered client-only (imported via
 * next/dynamic with ssr: false). ANSI colors in lines are passed through.
 */
export default function XtermView({
	subscribe,
	className,
	onSearchReady,
}: XtermViewProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const onSearchReadyRef = useRef(onSearchReady);
	useEffect(() => {
		onSearchReadyRef.current = onSearchReady;
	}, [onSearchReady]);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) {
			return;
		}
		const term = new Terminal({
			// The search addon's match decorations use the decoration API.
			allowProposedApi: true,
			convertEol: false,
			cursorBlink: false,
			cursorStyle: "bar",
			disableStdin: true,
			fontFamily:
				'ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Consolas, monospace',
			fontSize: 13,
			lineHeight: 1.25,
			scrollback: CONSOLE_BUFFER_LINES,
			theme: THEME,
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.loadAddon(
			new WebLinksAddon((_event, uri) => {
				window.open(uri, "_blank", "noopener,noreferrer");
			})
		);
		const search = new SearchAddon();
		term.loadAddon(search);
		term.open(container);
		onSearchReadyRef.current?.({
			clear: () => search.clearDecorations(),
			findNext: (query, incremental = false) =>
				query.term
					? search.findNext(query.term, searchOptions(query, incremental))
					: false,
			findPrevious: (query) =>
				query.term
					? search.findPrevious(query.term, searchOptions(query, false))
					: false,
			onResults: (listener) => {
				const subscription = search.onDidChangeResults((event) =>
					listener({ count: event.resultCount, index: event.resultIndex })
				);
				return () => subscription.dispose();
			},
		});

		const safeFit = () => {
			try {
				if (container.clientWidth > 0 && container.clientHeight > 0) {
					fit.fit();
				}
			} catch {
				// Terminal not attached yet.
			}
		};
		safeFit();
		const observer = new ResizeObserver(() => safeFit());
		observer.observe(container);

		let disposed = false;
		const unsubscribe = subscribe((event) => {
			if (disposed) {
				return;
			}
			if (event.type === "append") {
				term.write(toTerminalText(event.lines));
				return;
			}
			// Reset via the RIS escape sequence (not term.reset()) so it goes
			// through xterm's async write queue and stays ordered with appends.
			// xterm parses large writes in batches without blocking the UI.
			term.write(`${FULL_RESET}${toTerminalText(event.lines)}`);
		});

		return () => {
			disposed = true;
			onSearchReadyRef.current?.(null);
			unsubscribe();
			observer.disconnect();
			term.dispose();
		};
	}, [subscribe]);

	return (
		<div
			className={className}
			ref={containerRef}
			style={{ backgroundColor: THEME.background }}
		/>
	);
}
