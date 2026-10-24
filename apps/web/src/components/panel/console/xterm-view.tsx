"use client";

import "@xterm/xterm/css/xterm.css";

import { FitAddon } from "@xterm/addon-fit";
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

function toTerminalText(lines: string[]): string {
	return lines.map((line) => `${line.replace(NEWLINES, "\r\n")}\r\n`).join("");
}

export interface XtermViewProps {
	className?: string;
	/** Subscribe to console events (from the shared panel socket). */
	subscribe: (listener: ConsoleListener) => () => void;
}

/**
 * xterm.js view of the game console. Rendered client-only (imported via
 * next/dynamic with ssr: false). ANSI colors in lines are passed through.
 */
export default function XtermView({ subscribe, className }: XtermViewProps) {
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) {
			return;
		}
		const term = new Terminal({
			allowProposedApi: false,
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
		term.open(container);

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
