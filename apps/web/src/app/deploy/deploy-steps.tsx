"use client";

import type { PlanAvailabilityResponse } from "@alchemy/shared/availability";
import {
	GAME_LIST,
	type GameDefinition,
	type GameVariable,
} from "@alchemy/shared/games";
import {
	formatCents,
	gameMemoryMb,
	LOCATIONS,
	type LocationId,
	type LocationInfo,
	PLANS,
	type Plan,
	planSupportsGame,
	SELLABLE_PLAN_LIST,
	TRIAL,
} from "@alchemy/shared/plans";
import { Badge } from "@alchemy/ui/components/badge";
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
import { BellRing, Check, Eye, EyeOff, Lock } from "lucide-react";
import { useCallback, useId, useState } from "react";

import { ChoiceCard } from "@/components/choice-card";
import { GameIcon } from "@/components/game-icon";
import { PriceTag } from "@/components/price-tag";
import { PublicPlayAlert } from "@/components/public-play-alert";
import { WaitlistForm } from "@/components/waitlist-form";
import {
	comingSoonSummary,
	planInStockAnywhere,
	planStock,
	regionGroups,
} from "@/lib/availability";
import {
	BILLED_PER_STARTED_HOUR,
	firstBootText,
	USAGE_MINIMUM_NOTE,
} from "@/lib/copy";
import { formatMemory, formatRate } from "@/lib/format";
import {
	type BillingMode,
	cpuLabel,
	isFreeBilling,
	isRecommendedPlan,
	shortPlanName,
} from "@/lib/plans-view";
import {
	STATIC_IP_DESCRIPTION,
	STATIC_IP_TITLE,
	staticIpBillingNote,
	staticIpPriceLabel,
	WITHOUT_STATIC_IP_NOTE,
} from "@/lib/static-ip";
import { TRIAL_CHOICE, TRIAL_INACTIVE_DELETION_NOTE } from "@/lib/trial";

import { DEPLOY_STEPS, type DeployStep, STEP_HEADING_ID } from "./deploy-state";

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
					"flex w-full flex-col gap-1 border-t pt-3 text-left text-[13px] transition-colors disabled:cursor-not-allowed",
					active && "border-foreground text-foreground",
					done && "border-foreground/40 text-foreground",
					!(active || done) && "border-border text-muted-foreground"
				)}
				disabled={disabled}
				onClick={onClick}
				type="button"
			>
				<span className="flex size-4 items-center text-muted-foreground text-xs tabular-nums leading-4">
					{done ? <Check aria-hidden className="size-3.5" /> : `${index + 1}`}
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
				className="scroll-mt-4 font-semibold text-lg tracking-tight outline-none"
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
					description="Startup variables and config files can be changed later."
					title="Choose a game"
				/>
			</legend>
			<div className="grid gap-2 sm:grid-cols-2">
				{GAME_LIST.map((game) => (
					<ChoiceCard
						checked={selected === game.id}
						key={game.id}
						name="game"
						onSelect={onSelect}
						value={game.id}
					>
						<p className="flex items-center gap-2 font-medium text-sm">
							<GameIcon
								className="size-4 shrink-0 text-muted-foreground"
								gameId={game.id}
							/>
							{game.name}
						</p>
						<p className="mt-1 text-[13px] text-muted-foreground tabular-nums">
							Min {formatMemory(game.minMemoryMb)} · online in{" "}
							{firstBootText(game)}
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
			<div className="flex items-start justify-between gap-4">
				<div className="min-w-0">
					<p className="font-medium text-sm">Start free</p>
					<p className="mt-1 text-[13px] text-muted-foreground tabular-nums">
						{TRIAL.freeHours} free hours on {plan.name} · sleeps when idle
					</p>
					{checked ? (
						<p className="mt-1 text-[13px] text-muted-foreground">
							Sleeps after {TRIAL.idleMinutes} idle minutes, no static IP.{" "}
							{TRIAL_INACTIVE_DELETION_NOTE}
						</p>
					) : null}
				</div>
				<p className="shrink-0 text-right font-medium text-sm tabular-nums">
					$0
				</p>
			</div>
		</ChoiceCard>
	);
}

function planReason(input: {
	game: GameDefinition;
	plan: Plan;
	region: LocationInfo | undefined;
	availability: PlanAvailabilityResponse | undefined;
}): string | null {
	const { availability, game, plan, region } = input;
	if (!planSupportsGame(plan, game)) {
		return unsupportedReason(plan, game);
	}
	if (!region) {
		return null;
	}
	const stock = planStock(plan, region.id, availability);
	if (stock === "sold_out") {
		return `Sold out in ${region.city} right now. Pick another region to use this plan.`;
	}
	if (stock !== "available") {
		return `Not available in ${region.city}. Pick another region to use this plan.`;
	}
	return null;
}

export function StepPlan({
	availability,
	billingMode,
	game,
	location,
	selected,
	onSelect,
	trial,
}: {
	/** Live stock (v5 B3); undefined = unknown, everything counts as in stock. */
	availability: PlanAvailabilityResponse | undefined;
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
					description={`Each plan is its own virtual machine. Plans too small for ${game.name} are disabled.`}
					title="Choose a plan"
				/>
			</legend>
			<div className="grid gap-2">
				{trial ? (
					<TrialChoice
						checked={selected === TRIAL_CHOICE}
						onSelect={onSelect}
						option={trial}
					/>
				) : null}
				{SELLABLE_PLAN_LIST.map((plan) => {
					const supported = planSupportsGame(plan, game);
					const reason = planReason({ availability, game, plan, region });
					const soldOutEverywhere =
						supported && !planInStockAnywhere(plan, availability);
					const recommended = supported && isRecommendedPlan(plan, game);
					return (
						<ChoiceCard
							checked={selected === plan.id}
							disabled={reason !== null}
							disabledReason={reason}
							key={plan.id}
							name="plan"
							onSelect={onSelect}
							value={plan.id}
						>
							<div className="flex items-start justify-between gap-4">
								<div className="min-w-0">
									<p className="flex flex-wrap items-center gap-2 font-medium text-sm">
										{plan.name}
										{soldOutEverywhere ? (
											<Badge variant="outline">Sold out · waitlist</Badge>
										) : null}
									</p>
									<p className="mt-1 text-[13px] text-muted-foreground tabular-nums">
										{cpuLabel(plan)} · {formatMemory(plan.memoryMb)} RAM ·{" "}
										{plan.volumeGb} GB volume
										{recommended
											? ` · Recommended for ${game.shortName}`
											: null}
									</p>
								</div>
								<PriceTag
									className="shrink-0 text-right font-medium text-sm tabular-nums"
									free={free}
								>
									{billingMode === "usage"
										? `${formatRate(plan.priceHourlyCents)}/h`
										: `${formatCents(plan.priceMonthlyCents)}/mo`}
								</PriceTag>
							</div>
						</ChoiceCard>
					);
				})}
			</div>
			{billingMode === "usage" ? (
				<p className="mt-3 text-[13px] text-muted-foreground">
					{BILLED_PER_STARTED_HOUR} {USAGE_MINIMUM_NOTE}
				</p>
			) : null}
		</fieldset>
	);
}

export function StepRegion({
	availability,
	gameId,
	plan,
	selected,
	onSelect,
	onSwitchPlan,
}: {
	availability: PlanAvailabilityResponse | undefined;
	gameId: GameDefinition["id"] | undefined;
	plan: Plan | undefined;
	selected: string | null;
	onSelect: (id: string) => void;
	onSwitchPlan: () => void;
}) {
	const { comingSoon, open, unavailable } = regionGroups(plan, availability);
	const available = open.filter((option) => option.stock === "available");
	const soldOut = open.filter((option) => option.stock === "sold_out");
	return (
		<fieldset>
			<legend className="contents">
				<StepHeading
					description="Pick the location closest to your players."
					title="Choose a region"
				/>
			</legend>
			{available.length > 0 ? (
				<div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
					{available.map(({ location }) => (
						<RegionCard
							checked={selected === location.id}
							key={location.id}
							location={location}
							onSelect={onSelect}
						/>
					))}
				</div>
			) : (
				<p className="text-muted-foreground text-sm">
					{plan
						? `${shortPlanName(plan)} is sold out in every open region right now. Join a waitlist below or switch plan.`
						: "No region is available right now."}
				</p>
			)}
			{plan && soldOut.length > 0 ? (
				<RegionWaitlistGroup
					description={`No ${shortPlanName(plan)} capacity here right now. We'll email you when it's back.`}
					gameId={gameId}
					locations={soldOut.map((option) => option.location)}
					planId={plan.id}
					reason="sold_out"
					title="Sold out right now"
				/>
			) : null}
			{plan && unavailable.length > 0 ? (
				<div className="mt-8 border-t pt-6">
					<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
						<p className="text-muted-foreground text-sm">
							Not available on {shortPlanName(plan)}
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
					<div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
						{unavailable.map((loc) => (
							<RegionCard
								checked={false}
								disabledReason={`${shortPlanName(plan)} isn't offered in ${loc.city}. Switch to a plan sold in this region to deploy here.`}
								key={loc.id}
								location={loc}
								onSelect={onSelect}
							/>
						))}
					</div>
				</div>
			) : null}
			{comingSoon.length > 0 ? (
				<RegionWaitlistGroup
					description={`${comingSoonSummary()} are coming soon. We'll email you when a region opens.`}
					gameId={gameId}
					locations={comingSoon}
					reason="region_coming_soon"
					title="US & Asia: coming soon"
				/>
			) : null}
		</fieldset>
	);
}

function RegionWaitlistGroup({
	title,
	description,
	locations,
	reason,
	planId,
	gameId,
}: {
	title: string;
	description: string;
	locations: LocationInfo[];
	reason: "sold_out" | "region_coming_soon";
	planId?: Plan["id"];
	gameId: GameDefinition["id"] | undefined;
}) {
	return (
		<section aria-label={title} className="mt-8 border-t pt-6">
			<h3 className="font-medium text-sm">{title}</h3>
			<p className="mt-1 mb-2 text-[13px] text-muted-foreground">
				{description}
			</p>
			<div className="divide-y border-y">
				{locations.map((location) => (
					<WaitlistRegionCard
						gameId={gameId}
						key={location.id}
						location={location}
						planId={planId}
						reason={reason}
					/>
				))}
			</div>
		</section>
	);
}

/** A region that can't be picked (sold out / coming soon) with an inline waitlist. */
function WaitlistRegionCard({
	location,
	reason,
	planId,
	gameId,
}: {
	location: LocationInfo;
	reason: "sold_out" | "region_coming_soon";
	planId?: Plan["id"];
	gameId: GameDefinition["id"] | undefined;
}) {
	const [open, setOpen] = useState(false);
	const show = useCallback(() => setOpen(true), []);
	return (
		<div className="flex flex-col gap-3 py-3 sm:flex-row sm:items-start sm:justify-between">
			<p className="text-sm">
				<span className="font-medium">{location.city}</span>
				<span className="text-muted-foreground">
					{" "}
					· {location.country} ·{" "}
					{reason === "sold_out" ? "Sold out" : "Coming soon"}
				</span>
			</p>
			<div className="sm:max-w-xs">
				{open ? (
					<WaitlistForm
						focusOnMount
						gameId={gameId}
						location={location.id}
						planId={planId}
						reason={reason}
						title={
							reason === "sold_out"
								? `Notify me when it's back in ${location.city}`
								: undefined
						}
					/>
				) : (
					<Button onClick={show} size="sm" type="button" variant="outline">
						<BellRing /> Notify me
					</Button>
				)}
			</div>
		</div>
	);
}

function RegionCard({
	location,
	checked,
	disabledReason,
	onSelect,
}: {
	location: LocationInfo;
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
			<span className="font-medium text-sm">{location.city}</span>
			<span className="text-[13px] text-muted-foreground">
				{location.country}
			</span>
		</ChoiceCard>
	);
}

const STATIC_IP_ON_NOTE =
	"You can turn it off later in Settings; the address changes once when you do.";

/** v5 B2: the Static IP add-on toggle on the Configure step. */
export interface StaticIpChoice {
	billingMode: BillingMode;
	checked: boolean;
	onChange: (checked: boolean) => void;
}

function StaticIpOption({ choice }: { choice: StaticIpChoice }) {
	const id = useId();
	const note = choice.checked ? STATIC_IP_ON_NOTE : WITHOUT_STATIC_IP_NOTE;
	const noteId = `${id}-note`;
	return (
		<div className="mt-8 border-t pt-6">
			<h3 className="mb-4 font-medium text-sm">Add-ons</h3>
			<div className="flex items-start gap-3">
				<Switch
					aria-describedby={noteId}
					checked={choice.checked}
					id={id}
					onCheckedChange={choice.onChange}
				/>
				<div className="grid min-w-0 flex-1 gap-1">
					<div className="flex flex-wrap items-baseline justify-between gap-2">
						<label className="font-medium text-sm" htmlFor={id}>
							{STATIC_IP_TITLE}
						</label>
						<PriceTag
							className="text-[13px] text-muted-foreground"
							free={isFreeBilling(choice.billingMode)}
						>
							{staticIpPriceLabel(choice.billingMode)}
						</PriceTag>
					</div>
					<p className="text-[13px] text-muted-foreground">
						{STATIC_IP_DESCRIPTION} {staticIpBillingNote(choice.billingMode)}
					</p>
					<p className="text-[13px] text-muted-foreground" id={noteId}>
						{note}
					</p>
				</div>
			</div>
		</div>
	);
}

export function StepConfigure({
	game,
	name,
	variables,
	errors,
	onNameChange,
	onVariableChange,
	staticIp,
}: {
	game: GameDefinition;
	name: string;
	variables: Record<string, string>;
	errors: Partial<Record<string, string>>;
	onNameChange: (name: string) => void;
	onVariableChange: (key: string, value: string) => void;
	/** Shown when the add-on can be bought (not for trials). */
	staticIp: StaticIpChoice | null;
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
				description="Name your server and set its startup variables."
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

			<h3 className="mt-8 mb-4 border-t pt-6 font-medium text-sm">
				Startup variables
			</h3>
			<PublicPlayAlert
				className="mb-5 grid gap-2"
				game={game}
				values={variables}
			/>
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
			{staticIp ? <StaticIpOption choice={staticIp} /> : null}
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
				<span className="font-mono font-normal text-[11px] text-muted-foreground">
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
