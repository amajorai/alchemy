"use client";

import { type GameDefinition, getGame } from "@alchemy/shared/games";
import {
	getPlan,
	LOCATION_LIST,
	type LocationId,
	type PlanId,
	type TrialStatusDto,
	trialSupportsGame,
} from "@alchemy/shared/plans";
import { TURNSTILE_ACTIONS } from "@alchemy/shared/turnstile";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, MailWarning } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { TurnstileWidget } from "@/components/turnstile-widget";
import { api } from "@/lib/api";
import { READY_IN } from "@/lib/copy";
import { errorMessage } from "@/lib/errors";
import { type BillingMode, defaultPlanFor } from "@/lib/plans-view";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { TRIAL_CHOICE, trialUnavailableText } from "@/lib/trial";
import { useAccount, useCatalog, useFeatures } from "@/lib/use-billing";

import {
	buildCreateInput,
	DEPLOY_STEPS,
	type DeployDraft,
	type DeployStep,
	defaultVariables,
	deploySearchParams,
	initialDeployState,
	isLocationAllowed,
	isPlanAllowed,
	maxReachableStep,
	STEP_HEADING_ID,
	stepComplete,
	suggestName,
	validateVariables,
	withTrial,
} from "./deploy-state";
import {
	StepConfigure,
	StepGame,
	StepPlan,
	Stepper,
	StepRegion,
	type TrialOption,
} from "./deploy-steps";
import { DeploySummary, MobileDeployBar } from "./deploy-summary";

const FORM_ID = "deploy-wizard-form";

function prefersReducedMotion(): boolean {
	return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function stepForErrors(errors: Record<string, string>): DeployStep | null {
	if (errors.gameId) {
		return 0;
	}
	if (errors.planId) {
		return 1;
	}
	if (errors.location) {
		return 2;
	}
	return null;
}

function trialOptionFor(
	offered: boolean,
	game: GameDefinition | undefined,
	status: TrialStatusDto | undefined
): TrialOption | null {
	if (!(offered && game && trialSupportsGame(game.id))) {
		return null;
	}
	return { unavailable: trialUnavailableText(status) };
}

function submitLabelFor(billingMode: BillingMode, trial: boolean): string {
	if (trial) {
		return "Start free server";
	}
	return billingMode === "free" ? "Deploy server" : "Continue to checkout";
}

/** Trial-only checks on the last step: verified email and Turnstile (v4 F10). */
function TrialChecks({
	emailVerified,
	siteKey,
	onToken,
	resetKey,
}: {
	emailVerified: boolean;
	siteKey: string | null;
	onToken: (token: string | null) => void;
	resetKey: number;
}) {
	return (
		<div className="mt-8 grid gap-4 border-t pt-6">
			<h3 className="label-caps">Free trial</h3>
			{emailVerified ? null : (
				<Alert>
					<MailWarning />
					<AlertTitle>Verify your email first</AlertTitle>
					<AlertDescription>
						Free servers need a verified email address. Open the link we sent
						you, then come back to deploy.
					</AlertDescription>
				</Alert>
			)}
			{siteKey ? (
				<TurnstileWidget
					action={TURNSTILE_ACTIONS.createServer}
					onToken={onToken}
					resetKey={resetKey}
					siteKey={siteKey}
				/>
			) : null}
		</div>
	);
}

export function DeployWizard() {
	const searchParams = useSearchParams();
	const router = useRouter();
	const queryClient = useQueryClient();
	const [initial] = useState(() => initialDeployState(searchParams));
	const [draft, setDraft] = useState<DeployDraft>(initial.draft);
	const [step, setStep] = useState<DeployStep>(initial.step);
	const [errors, setErrors] = useState<Record<string, string>>({});
	// A user-typed name is kept when switching games; auto-suggestions are replaced.
	const [nameTouched, setNameTouched] = useState(initial.nameFromUrl);

	const catalog = useCatalog();
	const billingMode = catalog.data?.billingMode ?? "subscription";
	const features = useFeatures();
	const account = useAccount(features.trial);
	const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
	// Bumped after a failed submit that spent the single-use Turnstile token.
	const [turnstileResetKey, setTurnstileResetKey] = useState(0);

	// Mirror step, game, plan, region and name in the URL (reload / share safe).
	// The native History API keeps Next's router in sync without a navigation.
	useEffect(() => {
		const qs = deploySearchParams(draft, step, nameTouched).toString();
		const next = `${window.location.pathname}?${qs}`;
		if (`${window.location.pathname}${window.location.search}` !== next) {
			window.history.replaceState(window.history.state, "", next);
		}
	}, [draft, step, nameTouched]);

	// Move focus to the new step's heading (not on first render).
	const shownStepRef = useRef<DeployStep>(step);
	useEffect(() => {
		if (shownStepRef.current === step) {
			return;
		}
		shownStepRef.current = step;
		document.getElementById(STEP_HEADING_ID)?.focus({ preventScroll: true });
		window.scrollTo({
			behavior: prefersReducedMotion() ? "auto" : "smooth",
			top: 0,
		});
	}, [step]);

	const game = draft.gameId ? getGame(draft.gameId) : undefined;
	const plan = draft.planId ? getPlan(draft.planId) : undefined;
	const location = LOCATION_LIST.find((l) => l.id === draft.location);

	// A successful create always navigates away; stay busy until it does so a
	// second click during the (slow) redirect cannot create a duplicate server.
	const [redirecting, setRedirecting] = useState(false);
	// Synchronous latch: blocks a second submit before React re-renders.
	const submittingRef = useRef<boolean>(false);

	const create = useMutation({
		mutationFn: api.createServer,
		onError: (error, input) => {
			submittingRef.current = false;
			if (input.turnstileToken) {
				setTurnstileToken(null);
				setTurnstileResetKey((key) => key + 1);
			}
			toast.error(errorMessage(error, "Could not create the server"));
		},
		onSuccess: async ({ checkoutUrl, server }) => {
			setRedirecting(true);
			await queryClient.invalidateQueries({ queryKey: queryKeys.servers });
			queryClient.invalidateQueries({ queryKey: queryKeys.account });
			if (checkoutUrl) {
				toast.loading("Redirecting to checkout…");
				window.location.assign(checkoutUrl);
				return;
			}
			toast.success(`${server.name} is being provisioned`);
			router.push(routes.server(server.id));
		},
	});
	const { mutate: createServer } = create;

	const selectGame = useCallback(
		(gameId: string) => {
			const next = getGame(gameId);
			if (!next) {
				return;
			}
			setDraft((d) => ({
				...d,
				gameId: next.id,
				name: nameTouched && d.name.trim() ? d.name : suggestName(next),
				// Keep a compatible choice; otherwise preselect the game's recommended plan.
				planId:
					d.planId && isPlanAllowed(d.planId, next.id)
						? d.planId
						: defaultPlanFor(next, d.location),
				trial: Boolean(d.trial) && trialSupportsGame(next.id),
				variables: d.gameId === next.id ? d.variables : defaultVariables(next),
			}));
			setErrors({});
		},
		[nameTouched]
	);

	// Plan and region constrain each other: picking one clears the other if the pair is invalid.
	const selectPlan = useCallback((planId: string) => {
		setDraft((d) => {
			if (planId === TRIAL_CHOICE) {
				return withTrial(d, true);
			}
			const next = planId as PlanId;
			return {
				...d,
				location:
					d.location && isLocationAllowed(next, d.location) ? d.location : null,
				planId: next,
				trial: false,
			};
		});
		setErrors(({ planId: _plan, location: _location, ...rest }) => rest);
	}, []);

	const selectLocation = useCallback((locationId: string) => {
		setDraft((d) => {
			const next = locationId as LocationId;
			return {
				...d,
				location: next,
				planId: d.planId && isLocationAllowed(d.planId, next) ? d.planId : null,
				trial:
					Boolean(d.trial) &&
					d.planId !== null &&
					isLocationAllowed(d.planId, next),
			};
		});
		setErrors(({ location: _location, ...rest }) => rest);
	}, []);

	const changeName = useCallback((name: string) => {
		setNameTouched(true);
		setDraft((d) => ({ ...d, name }));
		setErrors(({ name: _removed, ...rest }) => rest);
	}, []);

	const changeVariable = useCallback((key: string, value: string) => {
		setDraft((d) => ({ ...d, variables: { ...d.variables, [key]: value } }));
	}, []);

	const trialOption = trialOptionFor(features.trial, game, account.data?.trial);
	const isTrial = Boolean(draft.trial);
	const needsTurnstile = isTrial && features.turnstileSiteKey !== null;

	const submit = useCallback(() => {
		if (submittingRef.current) {
			return;
		}
		const result = buildCreateInput(draft);
		if (!result.ok) {
			setErrors(result.errors);
			const target = stepForErrors(result.errors);
			if (target !== null) {
				setStep(target);
			}
			toast.error("Please fix the highlighted fields");
			return;
		}
		if (result.input.trial && needsTurnstile && !turnstileToken) {
			toast.error("Complete the verification first");
			return;
		}
		setErrors({});
		submittingRef.current = true;
		createServer(
			result.input.trial && turnstileToken
				? { ...result.input, turnstileToken }
				: result.input
		);
	}, [draft, createServer, needsTurnstile, turnstileToken]);

	const goBack = useCallback(() => {
		setStep((s) => Math.max(0, s - 1) as DeployStep);
	}, []);
	const goToPlan = useCallback(() => setStep(1), []);

	const onFormSubmit = useCallback(
		(event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			if (step === 3) {
				submit();
				return;
			}
			if (stepComplete(draft, step)) {
				setStep((step + 1) as DeployStep);
			}
		},
		[step, draft, submit]
	);

	// Variable errors are derived live; other field errors come from the last submit attempt.
	const visibleErrors = game
		? {
				...Object.fromEntries(
					Object.entries(errors).filter(
						([key]) => !game.variables.some((v) => v.key === key)
					)
				),
				...validateVariables(game, draft.variables),
			}
		: errors;
	const busy = create.isPending || redirecting;
	const submitLabel = submitLabelFor(billingMode, isTrial);
	const summaryBilling = isTrial ? "free" : billingMode;

	return (
		<div className="mx-auto w-full max-w-6xl px-4 pt-10 pb-32 sm:px-6 sm:pt-14 lg:pb-14">
			<div className="mb-10">
				<h1 className="font-semibold text-3xl tracking-[-0.04em] sm:text-4xl">
					Deploy a game server
				</h1>
				<p className="mt-2 text-muted-foreground">
					A dedicated server, ready in {READY_IN}.
				</p>
			</div>

			<Stepper
				current={step}
				maxReachable={Math.max(step, maxReachableStep(draft)) as DeployStep}
				onGoTo={setStep}
			/>

			<div className="mt-10 grid gap-8 lg:grid-cols-[1fr_340px] lg:gap-12">
				<form
					aria-label={DEPLOY_STEPS[step]}
					className="min-w-0"
					id={FORM_ID}
					noValidate
					onSubmit={onFormSubmit}
				>
					{step === 0 ? (
						<StepGame onSelect={selectGame} selected={draft.gameId} />
					) : null}
					{step === 1 && game ? (
						<StepPlan
							billingMode={billingMode}
							game={game}
							location={draft.location}
							onSelect={selectPlan}
							selected={isTrial ? TRIAL_CHOICE : draft.planId}
							trial={trialOption}
						/>
					) : null}
					{step === 2 ? (
						<StepRegion
							onSelect={selectLocation}
							onSwitchPlan={goToPlan}
							plan={plan}
							selected={draft.location}
						/>
					) : null}
					{step === 3 && game ? (
						<StepConfigure
							errors={visibleErrors}
							game={game}
							name={draft.name}
							onNameChange={changeName}
							onVariableChange={changeVariable}
							variables={draft.variables}
						/>
					) : null}
					{step === 3 && isTrial ? (
						<TrialChecks
							emailVerified={account.data?.user.emailVerified ?? true}
							onToken={setTurnstileToken}
							resetKey={turnstileResetKey}
							siteKey={features.turnstileSiteKey}
						/>
					) : null}

					<div className="mt-8 flex items-center justify-between gap-3 border-t pt-6">
						<Button
							disabled={step === 0}
							onClick={goBack}
							type="button"
							variant="ghost"
						>
							<ArrowLeft /> Back
						</Button>
						{/* Below lg the sticky bottom bar carries Continue / Deploy. */}
						{step < 3 ? (
							<Button
								className="hidden lg:inline-flex"
								disabled={!stepComplete(draft, step)}
								size="lg"
								type="submit"
							>
								Continue <ArrowRight />
							</Button>
						) : null}
					</div>
				</form>

				<DeploySummary
					billingMode={summaryBilling}
					game={game}
					isLastStep={step === 3}
					location={location}
					name={draft.name}
					onSubmit={submit}
					pending={busy}
					plan={plan}
					submitLabel={submitLabel}
				/>
			</div>
			<MobileDeployBar
				billingMode={summaryBilling}
				canContinue={stepComplete(draft, step)}
				formId={FORM_ID}
				game={game}
				isLastStep={step === 3}
				pending={busy}
				plan={plan}
				submitLabel={submitLabel}
			/>
		</div>
	);
}
