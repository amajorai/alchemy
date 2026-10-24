"use client";

import { TURNSTILE_SCRIPT_URL } from "@alchemy/shared/turnstile";
import { useEffect, useRef, useState } from "react";

/**
 * Cloudflare Turnstile widget (v4 F10/F12), rendered only when the API
 * reports a site key (`CatalogFeatures.turnstileSiteKey`). The script is
 * loaded once per page in explicit-render mode; the token is handed to
 * `onToken` and reset to null when it expires or fails. Tokens are single
 * use: bump `resetKey` after every submit that spent one, and the widget
 * re-runs the challenge and hands over a fresh token.
 */

interface TurnstileApi {
	remove: (widgetId: string) => void;
	render: (
		element: HTMLElement,
		options: {
			action: string;
			callback: (token: string) => void;
			"error-callback": () => void;
			"expired-callback": () => void;
			sitekey: string;
			theme: "dark" | "light" | "auto";
		}
	) => string;
	reset: (widgetId: string) => void;
}

declare global {
	interface Window {
		turnstile?: TurnstileApi;
	}
}

const SCRIPT_ID = "cf-turnstile-script";
let scriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
	if (window.turnstile) {
		return Promise.resolve(window.turnstile);
	}
	if (scriptPromise) {
		return scriptPromise;
	}
	scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
		const existing = document.getElementById(SCRIPT_ID);
		const script =
			existing instanceof HTMLScriptElement
				? existing
				: document.createElement("script");
		script.addEventListener("load", () => {
			if (window.turnstile) {
				resolve(window.turnstile);
			} else {
				reject(new Error("Turnstile failed to initialise"));
			}
		});
		script.addEventListener("error", () => {
			scriptPromise = null;
			reject(new Error("Could not load the verification widget"));
		});
		if (!existing) {
			script.id = SCRIPT_ID;
			script.src = `${TURNSTILE_SCRIPT_URL}?render=explicit`;
			script.async = true;
			script.defer = true;
			document.head.append(script);
		}
	});
	return scriptPromise;
}

export function TurnstileWidget({
	siteKey,
	action,
	onToken,
	resetKey = 0,
	className,
}: {
	siteKey: string;
	/** `TURNSTILE_ACTIONS` value the API checks. */
	action: string;
	onToken: (token: string | null) => void;
	/** Changing this resets the widget (after a submit spent the token). */
	resetKey?: number;
	className?: string;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const onTokenRef = useRef(onToken);
	const widgetIdRef = useRef<string | null>(null);
	const lastResetKeyRef = useRef(resetKey);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		onTokenRef.current = onToken;
	}, [onToken]);

	useEffect(() => {
		if (lastResetKeyRef.current === resetKey) {
			return;
		}
		lastResetKeyRef.current = resetKey;
		const widgetId = widgetIdRef.current;
		if (widgetId && window.turnstile) {
			window.turnstile.reset(widgetId);
		}
		onTokenRef.current(null);
	}, [resetKey]);

	useEffect(() => {
		let disposed = false;
		loadTurnstile()
			.then((turnstile) => {
				const element = containerRef.current;
				if (disposed || !element) {
					return;
				}
				widgetIdRef.current = turnstile.render(element, {
					action,
					callback: (token) => onTokenRef.current(token),
					"error-callback": () => onTokenRef.current(null),
					"expired-callback": () => onTokenRef.current(null),
					sitekey: siteKey,
					theme: "dark",
				});
			})
			.catch((reason: unknown) => {
				if (!disposed) {
					setError(
						reason instanceof Error
							? reason.message
							: "Could not load the verification widget"
					);
				}
			});
		return () => {
			disposed = true;
			const widgetId = widgetIdRef.current;
			widgetIdRef.current = null;
			if (widgetId && window.turnstile) {
				window.turnstile.remove(widgetId);
			}
			onTokenRef.current(null);
		};
	}, [action, siteKey]);

	return (
		<div className={className}>
			<div ref={containerRef} />
			{error ? (
				<p className="text-destructive text-xs" role="alert">
					{error}. Disable content blockers for this page and reload.
				</p>
			) : null}
		</div>
	);
}
