"use client";

import { TURNSTILE_ACTIONS } from "@alchemy/shared/turnstile";
import { Button } from "@alchemy/ui/components/button";
import { Loader2, Sunrise } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { TurnstileWidget } from "@/components/turnstile-widget";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";

/** Refresh the server-rendered page while the server is starting or waking. */
export function AutoRefresh({
	active,
	intervalMs,
}: {
	active: boolean;
	intervalMs: number;
}) {
	const router = useRouter();
	useEffect(() => {
		if (!active) {
			return;
		}
		const timer = window.setInterval(() => router.refresh(), intervalMs);
		return () => window.clearInterval(timer);
	}, [active, intervalMs, router]);
	return null;
}

/** "Wake now" on the public page (v4 F12), behind Turnstile when configured. */
export function WakeNow({
	label,
	requiresTurnstile,
	siteKey,
}: {
	label: string;
	requiresTurnstile: boolean;
	siteKey: string | null;
}) {
	const router = useRouter();
	const [token, setToken] = useState<string | null>(null);
	const [resetKey, setResetKey] = useState(0);
	const [pending, setPending] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const needsToken = requiresTurnstile && siteKey !== null;
	const wake = useCallback(async () => {
		setPending(true);
		try {
			const result = await api.public.wake(label, token ?? undefined);
			setMessage(result.message);
			if (result.status === "queued" || result.status === "already_waking") {
				router.refresh();
			}
		} catch (error) {
			setMessage(errorMessage(error, "Could not wake the server"));
		} finally {
			setPending(false);
			if (token) {
				// Turnstile tokens are single use: get a fresh one for a retry.
				setToken(null);
				setResetKey((key) => key + 1);
			}
		}
	}, [label, router, token]);
	return (
		<div className="grid gap-3">
			{needsToken && siteKey ? (
				<TurnstileWidget
					action={TURNSTILE_ACTIONS.publicWake}
					onToken={setToken}
					resetKey={resetKey}
					siteKey={siteKey}
				/>
			) : null}
			<Button
				className="h-10 w-fit px-5"
				disabled={pending || (needsToken && !token)}
				onClick={wake}
			>
				{pending ? <Loader2 className="animate-spin" /> : <Sunrise />}
				Wake now
			</Button>
			<p aria-live="polite" className="min-h-4 text-muted-foreground text-xs">
				{message}
			</p>
		</div>
	);
}
