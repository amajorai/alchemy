"use client";

import {
	JoinWaitlistInputSchema,
	type WaitlistReason,
} from "@alchemy/shared/availability";
import type { GameId } from "@alchemy/shared/games";
import { LOCATIONS, type LocationId, type PlanId } from "@alchemy/shared/plans";
import { TURNSTILE_ACTIONS } from "@alchemy/shared/turnstile";
import { Button } from "@alchemy/ui/components/button";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { useMutation } from "@tanstack/react-query";
import { BellRing, CheckCircle2, Loader2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { TurnstileWidget } from "@/components/turnstile-widget";
import { api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { errorMessage } from "@/lib/errors";
import { useFeatures } from "@/lib/use-billing";

/**
 * Waitlist sign-up (v5 B3 sold-out plans, M5 coming-soon regions). The
 * email is prefilled from the session; Turnstile runs when configured.
 * The API answers `{ ok: true }` whether or not the email was listed.
 */
export function WaitlistForm({
	location,
	planId,
	gameId,
	reason,
	title,
	focusOnMount = false,
}: {
	location: LocationId;
	planId?: PlanId;
	gameId?: GameId;
	reason: WaitlistReason;
	/** Heading above the form; defaults to the region. */
	title?: string;
	/**
	 * Focus the email input on mount. Set when the form replaces the button
	 * that opened it, so keyboard and screen-reader focus is not lost.
	 */
	focusOnMount?: boolean;
}) {
	const id = useId();
	const { data: session } = authClient.useSession();
	const features = useFeatures();
	const siteKey = features.turnstileSiteKey;
	const [email, setEmail] = useState(session?.user.email ?? "");
	const [error, setError] = useState<string | null>(null);
	const [token, setToken] = useState<string | null>(null);
	const [resetKey, setResetKey] = useState(0);
	const join = useMutation({
		mutationFn: api.waitlist,
		onError: (cause) => {
			setError(errorMessage(cause, "Could not join the waitlist"));
			setToken(null);
			setResetKey((key) => key + 1);
		},
	});
	const onEmail = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
		setEmail(event.target.value);
		setError(null);
	}, []);
	// Not a <form>: this renders inside the deploy wizard's <form>, and HTML
	// drops nested forms, so a submit here would submit the wizard instead.
	const onSubmit = useCallback(
		(event: React.SyntheticEvent) => {
			event.preventDefault();
			event.stopPropagation();
			const parsed = JoinWaitlistInputSchema.safeParse({
				email,
				gameId,
				location,
				planId,
				reason,
				turnstileToken: token ?? undefined,
			});
			if (!parsed.success) {
				setError("Enter a valid email address");
				return;
			}
			if (siteKey && !token) {
				setError("Complete the verification first");
				return;
			}
			setError(null);
			join.mutate(parsed.data);
		},
		[email, gameId, join, location, planId, reason, siteKey, token]
	);
	const onEmailKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLInputElement>) => {
			if (event.key === "Enter") {
				onSubmit(event);
			}
		},
		[onSubmit]
	);
	const inputRef = useRef<HTMLInputElement>(null);
	const doneRef = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (focusOnMount) {
			inputRef.current?.focus();
		}
	}, [focusOnMount]);
	// The success message replaces the focused button: move focus to it so
	// focus does not drop to <body> and screen readers read it.
	useEffect(() => {
		if (join.isSuccess) {
			doneRef.current?.focus();
		}
	}, [join.isSuccess]);
	const { city } = LOCATIONS[location];
	if (join.isSuccess) {
		return (
			<p
				className="flex items-start gap-2 rounded-sm text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
				ref={doneRef}
				role="status"
				tabIndex={-1}
			>
				<CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
				<span>
					You're on the list. We'll email {email.trim()} when{" "}
					{reason === "sold_out" ? "this plan is back" : `${city} opens`}.
				</span>
			</p>
		);
	}
	const errorId = `${id}-error`;
	return (
		<fieldset
			aria-label={title ?? `Waitlist for ${city}`}
			className="m-0 grid min-w-0 gap-3 border-0 p-0"
		>
			<p className="flex items-center gap-1.5 font-medium text-sm">
				<BellRing aria-hidden className="size-3.5 text-muted-foreground" />
				{title ?? `Get notified when ${city} opens`}
			</p>
			<div className="grid gap-1.5">
				<Label className="sr-only" htmlFor={id}>
					Email for the {city} waitlist
				</Label>
				<div className="flex flex-col gap-2 sm:flex-row">
					<Input
						aria-describedby={error ? errorId : undefined}
						aria-invalid={error ? true : undefined}
						autoComplete="email"
						className="sm:flex-1"
						id={id}
						inputMode="email"
						maxLength={254}
						onChange={onEmail}
						onKeyDown={onEmailKeyDown}
						placeholder="you@example.com"
						ref={inputRef}
						type="email"
						value={email}
					/>
					<Button
						disabled={join.isPending}
						onClick={onSubmit}
						type="button"
						variant="outline"
					>
						{join.isPending ? <Loader2 className="animate-spin" /> : null}
						Join waitlist
					</Button>
				</div>
				{error ? (
					<p className="text-destructive text-xs" id={errorId} role="alert">
						{error}
					</p>
				) : null}
			</div>
			{siteKey ? (
				<TurnstileWidget
					action={TURNSTILE_ACTIONS.joinWaitlist}
					onToken={setToken}
					resetKey={resetKey}
					siteKey={siteKey}
				/>
			) : null}
			<p className="text-[11px] text-muted-foreground">
				We only use this address to tell you about availability.
			</p>
		</fieldset>
	);
}
