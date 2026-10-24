"use client";

import {
	GAME_LIST,
	type GameDefinition,
	type GameVariable,
} from "@alchemy/shared/games";
import {
	formatCents,
	gameMemoryMb,
	type LOCATION_LIST,
	LOCATIONS,
	type LocationId,
	PLAN_LIST,
	PLANS,
	type Plan,
	planAvailableIn,
	planSupportsGame,
	TRIAL,
} from "@alchemy/shared/plans";
import { Button } from "@alchemy/ui/components/button";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Switch } from "@alchemy/ui/components/switch";
import { cn } from "@alchemy/ui/lib/utils";
import { Check, Eye, EyeOff, Lock, Star } from "lucide-react";
import { useCallback, useId, useState } from "react";

import { ChoiceCard } from "@/components/choice-card";
import { GameIcon } from "@/components/game-icon";
import { PriceTag } from "@/components/price-tag";
import { formatMemory, formatRate } from "@/lib/format";
import {
	type BillingMode,
	isFreeBilling,
	isRecommendedPlan,
	POPULAR_PLAN_ID,
} from "@/lib/plans-view";
import { TRIAL_CHOICE } from "@/lib/trial";

import {
	DEPLOY_STEPS,
	type DeployStep,
	partitionLocations,
	STEP_HEADING_ID,
} from "./deploy-state";

export function Stepper({
	current,
	maxReachable,
	onGoTo,
}: {
	current: DeployStep;
	maxReachable: DeployStep;
	onGoTo: (step: DeployStep) => void;
}) {
	return (
		<nav aria-label="Deploy progress">
			<ol className="grid grid-cols-4 gap-2 sm:gap-4">
				{DEPLOY_STEPS.map((label, i) => (
					<StepperItem
						current={current}
						disabled={i > maxReachable}
						index={i as DeployStep}
						key={label}
						label={label}
						onGoTo={onGoTo}
					/>
				))}
			</ol>
		</nav>
	);
}

function StepperItem({
	index,
	label,
	current,
	disabled,
	onGoTo,
}: {
	index: DeployStep;
	label: string;
	current: DeployStep;
	disabled: boolean;
	onGoTo: (step: DeployStep) => void;
}) {
	const done = index < current;
	const active = index === current;
	const onClick = useCallback(() => onGoTo(index), [onGoTo, index]);
	return (
		<li>
			<button
				aria-current={active ? "step" : undefined}
				className={cn(
					"flex w-full flex-col gap-1.5 border-t pt-3 text-left text-[13px] transition-colors disabled:cursor-not-allowed",
					active && "border-foreground text-foreground",
					done && "border-foreground/40 text-foreground",
					!(active || done) && "border-border text-muted-foreground"
				)}
				disabled={disabled}
				onClick={onClick}
				type="button"
			>
				<span className="font-mono text-muted-foreground text-xs">
					{done ? <Check className="inline size-3" /> : `0${index + 1}`}
				</span>
				<span className="truncate font-medium">{label}</span>
			</button>
		</li>
	);
}

function StepHeading({
	title,
	description,
}: {
	title: string;
	description?: string;
}) {
	return (
		<div className="mb-5">
			<h2
				className="scroll-mt-4 font-semibold text-xl tracking-[-0.03em] outline-none"
				id={STEP_HEADING_ID}
				tabIndex={-1}
			>
				{title}
			</h2>
			{description ? (
				<p className="mt-1 text-muted-foreground text-sm">{description}</p>
			) : null}
		</div>
	);
}

export function StepGame({
	selected,
	onSelect,
}: {
	selected: string | null;
	onSelect: (id: string) => void;
}) {
	return (
		<fieldset>
			<legend className="contents">
				<StepHeading
					description="You can change startup variables and every config file later."
					title="Choose a game"
				/>
			</legend>
			<div className="grid gap-3 sm:grid-cols-2">
				{GAME_LIST.map((game) => (
					<ChoiceCard
						checked={selected === game.id}
						key={game.id}
						name="game"
						onSelect={onSelect}
						value={game.id}
					>
						<div className="flex items-center gap-3">
							<GameIcon className="size-11" gameId={game.id} />
							<div>
								<p className="font-medium">{game.name}</p>
								<p className="font-mono text-[11px] text-muted-foreground">
									min {formatMemory(game.minMemoryMb)} · ≈{game.installSizeGb}{" "}
									GB install
								</p>
							</div>
						</div>
						<p className="mt-3 text-muted-foreground text-sm">
							{game.description}
						</p>
					</ChoiceCard>
				))}
			</div>
		</fieldset>
	);
}

function unsupportedReason(plan: Plan, game: GameDefinition): string | null {
	if (gameMemoryMb(plan) < game.minMemoryMb) {
		return `${game.shortName} needs ${formatMemory(game.minMemoryMb)} RAM for the game`;
	}
	const neededVolume = Math.ceil(game.installSizeGb * 1.25);
	if (plan.volumeGb < neededVolume) {
		return `${game.shortName} needs at least a ${neededVolume} GB volume`;
	}
	return null;
}

/** "Start free" choice (v4 F10); `unavailable` explains why it can't be picked. */
export interface TrialOption {
	unavailable: string | null;
}

function TrialChoice({
	option,
	checked,
	onSelect,
}: {
	option: TrialOption;
	checked: boolean;
	onSelect: (id: string) => void;
}) {
	const plan = PLANS[TRIAL.planId];
	return (
		<ChoiceCard
			checked={checked}
			disabled={option.unavailable !== null}
			disabledReason={option.unavailable}
			name="plan"
			onSelect={onSelect}
			value={TRIAL_CHOICE}
		>
			<div className="flex flex-col gap-3 pr-8 sm:flex-row sm:items-center sm:justify-between">
				<div>
					<p className="flex flex-wrap items-center gap-2 font-medium">
						Start free
						<span className="rounded-full border border-foreground/30 px-2 py-0.5 font-normal text-[11px] text-foreground">
							No card needed
						</span>
					</p>
					<p className="mt-1 text-muted-foreground text-xs">
						{TRIAL.freeHours} running hours on {plan.name} ({plan.vcpu} vCPU ·{" "}
						{formatMemory(plan.memoryMb)}). Sleeps after {TRIAL.idleMinutes}{" "}
						idle minutes and wakes when you start it. Upgrade any time.
					</p>
				</div>
				<p className="shrink-0 font-medium font-mono text-base sm:text-right">
					$0
				</p>
			</div>
		</ChoiceCard>
	);
}

export function StepPlan({
	billingMode,
	game,
	location,
	selected,
	onSelect,
	trial,
}: {
	billingMode: BillingMode;
	game: GameDefinition;
	location: LocationId | null;
	selected: string | null;
	onSelect: (id: string) => void;
	/** Shown when the platform offers trials for this game. */
	trial?: TrialOption | null;
}) {
	const region = location ? LOCATIONS[location] : undefined;
	const free = isFreeBilling(billingMode);
	return (
		<fieldset>
			<legend className="contents">
				<StepHeading
					description={`Each plan is a dedicated server with its own CPU and memory. Plans too small for ${game.name} are disabled.`}
					title="Choose a plan"
				/>
			</legend>
			<div className="grid gap-3">
				{trial ? (
					<TrialChoice
						checked={selected === TRIAL_CHOICE}
						onSelect={onSelect}
						option={trial}
					/>
				) : null}
				{PLAN_LIST.map((plan) => {
					const supported = planSupportsGame(plan, game);
					const inRegion = !region || planAvailableIn(plan, region.id);
					let reason: string | null = null;
					if (!supported) {
						reason = unsupportedReason(plan, game);
					} else if (region && !inRegion) {
						reason = `Not available in ${region.city} — pick another region to use this plan`;
					}
					const recommended = supported && isRecommendedPlan(plan, game);
					return (
						<ChoiceCard
							checked={selected === plan.id}
							disabled={!(supported && inRegion)}
							disabledReason={reason}
							key={plan.id}
							name="plan"
							onSelect={onSelect}
							value={plan.id}
						>
							<div className="flex flex-col gap-3 pr-8 sm:flex-row sm:items-center sm:justify-between">
								<div>
									<p className="flex flex-wrap items-center gap-2 font-medium">
										{plan.name}
										{recommended ? (
											<span className="inline-flex items-center gap-1 rounded-full border border-foreground/30 px-2 py-0.5 font-normal text-[11px] text-foreground">
												<Star className="size-3 fill-current" /> Recommended for{" "}
												{game.shortName}
											</span>
										) : null}
										{plan.id === POPULAR_PLAN_ID ? (
											<span className="rounded-full border px-2 py-0.5 font-mono font-normal text-[10px] text-muted-foreground uppercase tracking-wider">
												Popular
											</span>
										) : null}
									</p>
									<p className="mt-1 text-muted-foreground text-xs">
										{plan.vcpu} {plan.dedicatedCpu ? "dedicated" : "shared"}{" "}
										vCPU · {formatMemory(plan.memoryMb)} RAM (
										{formatMemory(gameMemoryMb(plan))} for the game) ·{" "}
										{plan.volumeGb} GB volume
									</p>
								</div>
								<PriceTag className="shrink-0 sm:text-right" free={free}>
									<p>
										<span className="font-medium font-mono text-base">
											{formatCents(plan.priceMonthlyCents)}
										</span>
										<span className="text-muted-foreground text-xs">/mo</span>
									</p>
									<p className="font-mono text-[11px] text-muted-foreground">
										or {formatRate(plan.priceHourlyCents)}/h
									</p>
								</PriceTag>
							</div>
						</ChoiceCard>
					);
				})}
			</div>
		</fieldset>
	);
}

export function StepRegion({
	plan,
	selected,
	onSelect,
	onSwitchPlan,
}: {
	plan: Plan | undefined;
	selected: string | null;
	onSelect: (id: string) => void;
	onSwitchPlan: () => void;
}) {
	const { available, unavailable } = partitionLocations(plan);
	return (
		<fieldset>
			<legend className="contents">
				<StepHeading
					description="Pick the location closest to most of your players."
					title="Choose a region"
				/>
			</legend>
			<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
				{available.map((loc) => (
					<RegionCard
						checked={selected === loc.id}
						key={loc.id}
						location={loc}
						onSelect={onSelect}
					/>
				))}
			</div>
			{plan && unavailable.length > 0 ? (
				<div className="mt-8 border-t pt-6">
					<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
						<p className="text-muted-foreground text-sm">
							Not available on {plan.name}
						</p>
						<Button
							onClick={onSwitchPlan}
							size="sm"
							type="button"
							variant="link"
						>
							Switch plan
						</Button>
					</div>
					<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
						{unavailable.map((loc) => (
							<RegionCard
								checked={false}
								disabledReason={`${plan.name} isn't offered in ${loc.city}. Switch to a plan sold in this region to deploy here.`}
								key={loc.id}
								location={loc}
								onSelect={onSelect}
							/>
						))}
					</div>
				</div>
			) : null}
		</fieldset>
	);
}

function RegionCard({
	location,
	checked,
	disabledReason,
	onSelect,
}: {
	location: (typeof LOCATION_LIST)[number];
	checked: boolean;
	disabledReason?: string;
	onSelect: (id: string) => void;
}) {
	return (
		<ChoiceCard
			checked={checked}
			disabled={Boolean(disabledReason)}
			disabledReason={disabledReason}
			name="location"
			onSelect={onSelect}
			value={location.id}
		>
			<span className="font-mono text-[11px] text-muted-foreground uppercase">
				{location.id}
			</span>
			<span className="mt-3 font-medium">{location.city}</span>
			<span className="text-muted-foreground text-xs">{location.country}</span>
		</ChoiceCard>
	);
}

export function StepConfigure({
	game,
	name,
	variables,
	errors,
	onNameChange,
	onVariableChange,
}: {
	game: GameDefinition;
	name: string;
	variables: Record<string, string>;
	errors: Partial<Record<string, string>>;
	onNameChange: (name: string) => void;
	onVariableChange: (key: string, value: string) => void;
}) {
	const nameId = useId();
	const onNameInput = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			onNameChange(event.target.value),
		[onNameChange]
	);
	return (
		<div>
			<StepHeading
				description="Name your server and set the key startup variables."
				title="Configure"
			/>
			<div className="space-y-2">
				<Label htmlFor={nameId}>Server name</Label>
				<Input
					aria-describedby={`${nameId}-hint`}
					aria-invalid={errors.name ? true : undefined}
					autoComplete="off"
					id={nameId}
					maxLength={48}
					onChange={onNameInput}
					placeholder="My awesome server"
					value={name}
				/>
				<p
					className={cn(
						"text-xs",
						errors.name ? "text-destructive" : "text-muted-foreground"
					)}
					id={`${nameId}-hint`}
				>
					{errors.name ?? "Only you see this name. 2–48 characters."}
				</p>
			</div>

			<h3 className="label-caps mt-10 mb-5 border-t pt-8">Startup variables</h3>
			<div className="grid gap-5 sm:grid-cols-2">
				{game.variables
					.filter((v) => v.userEditable)
					.map((variable) => (
						<VariableField
							error={errors[variable.key]}
							key={variable.key}
							onChange={onVariableChange}
							value={variables[variable.key] ?? variable.default}
							variable={variable}
						/>
					))}
			</div>
		</div>
	);
}

interface ControlProps {
	/** Id of the hint / error text, for aria-describedby. */
	describedBy?: string;
	error?: string;
	id: string;
	onChange: (key: string, value: string) => void;
	value: string;
	variable: GameVariable;
}

function VariableField({
	variable,
	value,
	error,
	onChange,
}: {
	variable: GameVariable;
	value: string;
	error?: string;
	onChange: (key: string, value: string) => void;
}) {
	const id = useId();
	const hint =
		error ??
		(variable.generate
			? "Leave empty and a strong random password is generated for you."
			: variable.description);
	const hintId = `${id}-hint`;
	const props: ControlProps = {
		describedBy: hint ? hintId : undefined,
		error,
		id,
		onChange,
		value,
		variable,
	};
	return (
		<div className="space-y-2">
			<Label className="flex items-center gap-1.5" htmlFor={id}>
				{variable.type === "secret" ? (
					<Lock className="size-3 text-muted-foreground" />
				) : null}
				{variable.label}
				<span className="font-mono font-normal text-[10px] text-muted-foreground">
					{variable.key}
				</span>
			</Label>
			<VariableControl {...props} />
			{hint ? (
				<p
					className={cn(
						"text-xs",
						error ? "text-destructive" : "text-muted-foreground"
					)}
					id={hintId}
				>
					{hint}
				</p>
			) : null}
		</div>
	);
}

function VariableControl(props: ControlProps) {
	if (props.variable.type === "enum" && props.variable.options) {
		return <EnumControl {...props} options={props.variable.options} />;
	}
	if (props.variable.type === "boolean") {
		return <BooleanControl {...props} />;
	}
	if (props.variable.type === "secret") {
		return <SecretControl {...props} />;
	}
	return <TextControl {...props} />;
}

function EnumControl({
	describedBy,
	id,
	value,
	error,
	variable,
	onChange,
	options,
}: ControlProps & { options: string[] }) {
	const onValueChange = useCallback(
		(next: string | null) => onChange(variable.key, next ?? variable.default),
		[onChange, variable]
	);
	return (
		<Select onValueChange={onValueChange} value={value}>
			<SelectTrigger
				aria-describedby={describedBy}
				aria-invalid={error ? true : undefined}
				className="w-full"
				id={id}
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{options.map((option) => (
					<SelectItem key={option} value={option}>
						{option}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

function BooleanControl({
	describedBy,
	id,
	value,
	variable,
	onChange,
}: ControlProps) {
	const onCheckedChange = useCallback(
		(checked: boolean) => onChange(variable.key, checked ? "true" : "false"),
		[onChange, variable.key]
	);
	return (
		<div className="flex h-8 items-center gap-2">
			<Switch
				aria-describedby={describedBy}
				checked={value === "true"}
				id={id}
				onCheckedChange={onCheckedChange}
			/>
			<span className="text-muted-foreground text-xs">
				{value === "true" ? "Enabled" : "Disabled"}
			</span>
		</div>
	);
}

function SecretControl({
	describedBy,
	id,
	value,
	error,
	variable,
	onChange,
}: ControlProps) {
	const [reveal, setReveal] = useState(false);
	const toggle = useCallback(() => setReveal((r) => !r), []);
	const onInput = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			onChange(variable.key, event.target.value),
		[onChange, variable.key]
	);
	return (
		<div className="relative">
			<Input
				aria-describedby={describedBy}
				aria-invalid={error ? true : undefined}
				autoComplete="new-password"
				className="pr-9"
				id={id}
				onChange={onInput}
				placeholder={variable.generate ? "Generated automatically" : "Optional"}
				type={reveal ? "text" : "password"}
				value={value}
			/>
			<button
				aria-label={reveal ? "Hide value" : "Show value"}
				className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground hover:text-foreground"
				onClick={toggle}
				type="button"
			>
				{reveal ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
			</button>
		</div>
	);
}

function TextControl({
	describedBy,
	id,
	value,
	error,
	variable,
	onChange,
}: ControlProps) {
	const onInput = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			onChange(variable.key, event.target.value),
		[onChange, variable.key]
	);
	return (
		<Input
			aria-describedby={describedBy}
			aria-invalid={error ? true : undefined}
			id={id}
			inputMode={variable.type === "number" ? "numeric" : undefined}
			onChange={onInput}
			placeholder={variable.default}
			value={value}
		/>
	);
}
