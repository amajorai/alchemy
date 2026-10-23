"use client";

import { getGame } from "@alchemy/shared/games";
import {
	getPlan,
	LOCATION_LIST,
	type LocationId,
	type PlanId,
	planSupportsGame,
} from "@alchemy/shared/plans";
import { Button } from "@alchemy/ui/components/button";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Loader2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";

import {
	buildCreateInput,
	DEPLOY_STEPS,
	type DeployDraft,
	type DeployStep,
	defaultVariables,
	firstIncompleteStep,
	isLocationAllowed,
	isPlanAllowed,
	suggestName,
	validateVariables,
} from "./deploy-state";
import {
	StepConfigure,
	StepGame,
	StepPlan,
	Stepper,
	StepRegion,
} from "./deploy-steps";
import { DeploySummary } from "./deploy-summary";

function initialDraft(params: URLSearchParams): DeployDraft {
	const game = getGame(params.get("game") ?? "");
	const plan = getPlan(params.get("plan") ?? "");
	const planOk = plan && (!game || planSupportsGame(plan, game));
	return {
		gameId: game?.id ?? null,
		location: null,
		name: game ? suggestName(game) : "",
		planId: planOk ? plan.id : null,
		variables: game ? defaultVariables(game) : {},
	};
}

function stepComplete(draft: DeployDraft, step: DeployStep): boolean {
	switch (step) {
		case 0:
			return Boolean(draft.gameId);
		case 1:
			return isPlanAllowed(draft.planId, draft.gameId);
		case 2:
			return isLocationAllowed(draft.planId, draft.location);
		default:
			return true;
	}
}

/** Highest step the user may jump to via the stepper. */
function maxReachableStep(draft: DeployDraft): DeployStep {
	let step: DeployStep = 0;
	while (step < 3 && stepComplete(draft, step)) {
		step = (step + 1) as DeployStep;
	}
	return step;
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

export function DeployWizard() {
	const searchParams = useSearchParams();
	const router = useRouter();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<DeployDraft>(() =>
		initialDraft(searchParams)
	);
	// Deep links land on the first step that still needs input (never straight on configure).
	const [step, setStep] = useState<DeployStep>(
		() => Math.min(firstIncompleteStep(draft), 2) as DeployStep
	);
	const [errors, setErrors] = useState<Record<string, string>>({});
	// A user-typed name is kept when switching games; auto-suggestions are replaced.
	const [nameTouched, setNameTouched] = useState(false);

	const catalog = useQuery({
		queryFn: api.catalog,
		queryKey: queryKeys.catalog,
		staleTime: 5 * 60_000,
	});
	const billingMode = catalog.data?.billingMode ?? "subscription";

	const game = draft.gameId ? getGame(draft.gameId) : undefined;
	const plan = draft.planId ? getPlan(draft.planId) : undefined;
	const location = LOCATION_LIST.find((l) => l.id === draft.location);

	const create = useMutation({
		mutationFn: api.createServer,
		onError: (error) =>
			toast.error(errorMessage(error, "Could not create the server")),
		onSuccess: async ({ checkoutUrl, server }) => {
			await queryClient.invalidateQueries({ queryKey: queryKeys.servers });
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
				planId: d.planId && isPlanAllowed(d.planId, next.id) ? d.planId : null,
				variables: d.gameId === next.id ? d.variables : defaultVariables(next),
			}));
			setErrors({});
		},
		[nameTouched]
	);

	// Plan and region constrain each other: picking one clears the other if the pair is invalid.
	const selectPlan = useCallback((planId: string) => {
		setDraft((d) => {
			const next = planId as PlanId;
			return {
				...d,
				location:
					d.location && isLocationAllowed(next, d.location) ? d.location : null,
				planId: next,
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

	const submit = useCallback(() => {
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
		setErrors({});
		createServer(result.input);
	}, [draft, createServer]);

	const goBack = useCallback(() => {
		setStep((s) => Math.max(0, s - 1) as DeployStep);
	}, []);

	const onFormSubmit = useCallback(
		(event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			if (step === 3) {
				submit();
				return;
			}
			if (stepComplete(draft, step)) {
				setStep((step + 1) as DeployStep);
				window.scrollTo({ behavior: "smooth", top: 0 });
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
	const submitLabel =
		billingMode === "free" ? "Deploy server" : "Continue to checkout";

	return (
		<div className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6 sm:py-14">
			<div className="mb-10">
				<h1 className="font-semibold text-3xl tracking-[-0.04em] sm:text-4xl">
					Deploy a game server
				</h1>
				<p className="mt-2 text-muted-foreground">
					A dedicated Hetzner VM, ready in about a minute.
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
					noValidate
					onSubmit={onFormSubmit}
				>
					{step === 0 ? (
						<StepGame onSelect={selectGame} selected={draft.gameId} />
					) : null}
					{step === 1 && game ? (
						<StepPlan
							game={game}
							location={draft.location}
							onSelect={selectPlan}
							selected={draft.planId}
						/>
					) : null}
					{step === 2 ? (
						<StepRegion
							onSelect={selectLocation}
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

					<div className="mt-8 flex items-center justify-between gap-3 border-t pt-6">
						<Button
							disabled={step === 0}
							onClick={goBack}
							type="button"
							variant="ghost"
						>
							<ArrowLeft /> Back
						</Button>
						{step < 3 ? (
							<Button
								disabled={!stepComplete(draft, step)}
								size="lg"
								type="submit"
							>
								Continue <ArrowRight />
							</Button>
						) : (
							<Button
								className="lg:hidden"
								disabled={create.isPending}
								size="lg"
								type="submit"
							>
								{create.isPending ? <Loader2 className="animate-spin" /> : null}
								{submitLabel}
							</Button>
						)}
					</div>
				</form>

				<DeploySummary
					billingMode={billingMode}
					game={game}
					isLastStep={step === 3}
					location={location}
					name={draft.name}
					onSubmit={submit}
					pending={create.isPending}
					plan={plan}
					submitLabel={submitLabel}
				/>
			</div>
		</div>
	);
}
