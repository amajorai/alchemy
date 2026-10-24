"use client";

import type { CatalogFeatures, CreateServerInput } from "@alchemy/shared/api";
import type {
	CapacityUnavailableDetails,
	PlanAvailabilityResponse,
} from "@alchemy/shared/availability";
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
import { ArrowLeft, ArrowRight, MailWarning, PackageX } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import {
	type Dispatch,
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";

import { TurnstileWidget } from "@/components/turnstile-widget";
import { WaitlistForm } from "@/components/waitlist-form";
import { api } from "@/lib/api";
import {
	capacityMessage,
	capacityUnavailable,
	planStock,
} from "@/lib/availability";
import { firstBootText, MAX_FIRST_BOOT_MINUTES } from "@/lib/copy";
import { errorMessage } from "@/lib/errors";
import { eulaRequiredError, gameEula } from "@/lib/eula";
import { type BillingMode, defaultPlanFor } from "@/lib/plans-view";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { staticIpOffered } from "@/lib/static-ip";
import { TRIAL_CHOICE, trialUnavailableText } from "@/lib/trial";
import {
	useAccount,
	useCatalog,
	useFeatures,
	usePlanAvailability,
} from "@/lib/use-billing";

import {
	buildCreateInput,
	DEPLOY_STEPS,
	type DeployDraft,
	type DeployStep,
	defaultVariables,
	deploySearchParams,
	EULA_REQUIRED_ERROR,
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
	type StaticIpChoice,
	StepConfigure,
	StepGame,
	StepPlan,
	Stepper,
	StepRegion,
	type TrialOption,
} from "./deploy-steps";
import {
	DeploySummary,
	type EulaChoice,
	MobileDeployBar,
} from "./deploy-summary";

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

/** The API refused the create for capacity (v5 B3): explain and offer the waitlist. */
function CapacityNotice({
	details,
	gameId,
}: {
	details: CapacityUnavailableDetails | null;
	gameId: GameDefinition["id"];
}) {
	if (!details) {
		return null;
	}
	return (
		<Alert className="mt-8" role="status">
			<PackageX />
			<AlertTitle>Not available right now</AlertTitle>
			<AlertDescription className="grid gap-3">
				<p>{capacityMessage(details)}</p>
				<WaitlistForm
					gameId={gameId}
					location={details.location}
					planId={details.reason === "sold_out" ? details.planId : undefined}
					reason={
						details.reason === "region_closed"
							? "region_coming_soon"
							: "sold_out"
					}
					title="Get notified"
				/>
			</AlertDescription>
		</Alert>
	);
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

/** Toast for a draft that failed validation. */
function invalidDraftMessage(errors: Record<string, string>): string {
	const onlyEula = Object.keys(errors).length === 1 && "acceptEula" in errors;
	return onlyEula ? EULA_REQUIRED_ERROR : "Please fix the highlighted fields";
}

/** Drop the Static IP flag when the API doesn't offer the add-on (older APIs). */
function withOfferedAddons(
	input: CreateServerInput,
	addonOffered: boolean
): CreateServerInput {
	if (addonOffered || input.staticIp === undefined) {
		return input;
	}
	const { staticIp: _dropped, ...rest } = input;
	return rest;
}

/** v5 H10: honest first-boot time instead of "under a minute". */
function wizardSubtitle(game: GameDefinition | undefined): string {
	const boot = game
		? firstBootText(game)
		: `up to ${MAX_FIRST_BOOT_MINUTES} minutes`;
	return `Its own virtual machine. First boot takes ${boot}, including the game download.`;
}

/** v5 refusals of a create: capacity (waitlist) and a missing EULA acceptance. */
function handleCreateError(
	error: unknown,
	actions: {
		invalidateAvailability: () => void;
		setCapacityError: (details: CapacityUnavailableDetails) => void;
		setDraft: Dispatch<SetStateAction<DeployDraft>>;
		setErrors: Dispatch<SetStateAction<Record<string, string>>>;
	}
): void {
	const capacity = capacityUnavailable(error);
	if (capacity) {
		actions.setCapacityError(capacity);
		actions.invalidateAvailability();
		toast.error(capacityMessage(capacity));
		return;
	}
	if (eulaRequiredError(error)) {
		actions.setDraft((d) => ({ ...d, acceptEula: false }));
		actions.setErrors((current) => ({
			...current,
			acceptEula: EULA_REQUIRED_ERROR,
		}));
	}
	toast.error(errorMessage(error, "Could not create the server"));
}

/**
 * v5 wizard state derived from the draft: the Static IP add-on (B2), the
 * EULA checkbox (B7) and sold-out gating of Continue (B3).
 */
function useV5Choices(input: {
	availability: PlanAvailabilityResponse | undefined;
	billingMode: BillingMode;
	draft: DeployDraft;
	errors: Partial<Record<string, string>>;
	features: CatalogFeatures;
	setDraft: Dispatch<SetStateAction<DeployDraft>>;
	setErrors: Dispatch<SetStateAction<Record<string, string>>>;
	step: DeployStep;
}) {
	const {
		availability,
		billingMode,
		draft,
		errors,
		setDraft,
		setErrors,
		step,
	} = input;
	const changeStaticIp = useCallback(
		(staticIp: boolean) => setDraft((d) => ({ ...d, staticIp })),
		[setDraft]
	);
	const changeAcceptEula = useCallback(
		(acceptEula: boolean) => {
			setDraft((d) => ({ ...d, acceptEula }));
			setErrors(({ acceptEula: _removed, ...rest }) => rest);
		},
		[setDraft, setErrors]
	);
	const game = draft.gameId ? getGame(draft.gameId) : undefined;
	const plan = draft.planId ? getPlan(draft.planId) : undefined;
	const offerStaticIp = staticIpOffered({
		addonAvailable: input.features.staticIpAddon,
		trial: Boolean(draft.trial),
	});
	const eula = gameEula(game);
	const soldOut =
		plan !== undefined &&
		draft.location !== null &&
		planStock(plan, draft.location, availability) === "sold_out";
	const staticIpChoice: StaticIpChoice | null = offerStaticIp
		? {
				billingMode,
				checked: Boolean(draft.staticIp),
				onChange: changeStaticIp,
			}
		: null;
	const eulaChoice: EulaChoice | null = eula
		? {
				checked: Boolean(draft.acceptEula),
				error: errors.acceptEula ?? null,
				eula,
				onChange: changeAcceptEula,
			}
		: null;
	return {
		canContinue: stepComplete(draft, step) && !(soldOut && step <= 2),
		eulaChoice,
		offerStaticIp,
		/** The add-on as the summary shows it (null = not offered). */
		staticIp: offerStaticIp ? Boolean(draft.staticIp) : null,
		staticIpChoice,
	};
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
	const availability = usePlanAvailability().data;
	const [capacityError, setCapacityError] =
		useState<CapacityUnavailableDetails | null>(null);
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
			handleCreateError(error, {
				invalidateAvailability: () =>
					queryClient.invalidateQueries({
						queryKey: queryKeys.planAvailability,
					}),
				setCapacityError,
				setDraft,
				setErrors,
			});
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
				// Keep a compatible choice; otherwise preselect the game's recommended plan.
				// v5 B7: acceptance is per game.
				acceptEula: d.gameId === next.id ? d.acceptEula : false,
				gameId: next.id,
				name: nameTouched && d.name.trim() ? d.name : suggestName(next),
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
	const { canContinue, eulaChoice, offerStaticIp, staticIp, staticIpChoice } =
		useV5Choices({
			availability,
			billingMode,
			draft,
			errors,
			features,
			setDraft,
			setErrors,
			step,
		});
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
			toast.error(invalidDraftMessage(result.errors));
			return;
		}
		if (result.input.trial && needsTurnstile && !turnstileToken) {
			toast.error("Complete the verification first");
			return;
		}
		setErrors({});
		setCapacityError(null);
		submittingRef.current = true;
		const input = withOfferedAddons(result.input, offerStaticIp);
		createServer(
			input.trial && turnstileToken ? { ...input, turnstileToken } : input
		);
	}, [draft, createServer, needsTurnstile, offerStaticIp, turnstileToken]);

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
			if (canContinue) {
				setStep((step + 1) as DeployStep);
			}
		},
		[step, canContinue, submit]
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
				<p className="mt-2 text-muted-foreground">{wizardSubtitle(game)}</p>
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
							availability={availability}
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
							availability={availability}
							gameId={game?.id}
							onSelect={selectLocation}
							onSwitchPlan={goToPlan}
							plan={plan}
							selected={draft.location}
						/>
					) : null}
					{step === 3 && game ? (
						<>
							<StepConfigure
								errors={visibleErrors}
								game={game}
								name={draft.name}
								onNameChange={changeName}
								onVariableChange={changeVariable}
								staticIp={staticIpChoice}
								variables={draft.variables}
							/>
							<CapacityNotice details={capacityError} gameId={game.id} />
						</>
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
								disabled={!canContinue}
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
					eula={eulaChoice}
					game={game}
					isLastStep={step === 3}
					location={location}
					name={draft.name}
					onSubmit={submit}
					pending={busy}
					plan={plan}
					staticIp={staticIp}
					submitLabel={submitLabel}
				/>
			</div>
			<MobileDeployBar
				billingMode={summaryBilling}
				canContinue={canContinue}
				formId={FORM_ID}
				game={game}
				isLastStep={step === 3}
				pending={busy}
				plan={plan}
				staticIp={staticIp === true}
				submitLabel={submitLabel}
			/>
		</div>
	);
}
