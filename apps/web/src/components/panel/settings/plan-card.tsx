"use client";

import type { GameServerDto } from "@alchemy/shared/api";
import {
	formatCents,
	getPlan,
	PLAN_LIST,
	type Plan,
	SELLABLE_PLAN_LIST,
} from "@alchemy/shared/plans";
import {
	Alert,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@alchemy/ui/components/table";
import { cn } from "@alchemy/ui/lib/utils";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	Archive,
	ArrowDown,
	ArrowRight,
	ArrowUp,
	Loader2,
	Star,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatMemory, formatRate } from "@/lib/format";
import {
	canChangePlanNow,
	type DiffDirection,
	type PlanDiffRow,
	type PlanOption,
	planChangeNotice,
	planChoices,
	planDiff,
	planOptions,
	retiredPlanSuccessor,
	trialUpgradeCheckoutUrl,
} from "@/lib/panel/plan-change";
import { panelKeys } from "@/lib/panel/queries";
import {
	cpuLabel,
	FREE_PRICE_LABEL,
	isRecommendedPlan,
	shortPlanName,
} from "@/lib/plans-view";
import { queryKeys } from "@/lib/query-keys";

import { usePanel } from "../panel-context";

const ARROWS: Record<DiffDirection, typeof ArrowUp> = {
	down: ArrowDown,
	same: ArrowRight,
	up: ArrowUp,
};

function DiffTable({ rows }: { rows: PlanDiffRow[] }) {
	return (
		<Table>
			<TableHeader>
				<TableRow>
					<TableHead />
					<TableHead>Current</TableHead>
					<TableHead>New</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{rows.map((row) => {
					const Icon = ARROWS[row.direction];
					return (
						<TableRow key={row.label}>
							<TableCell className="text-muted-foreground">
								{row.label}
							</TableCell>
							<TableCell className="font-mono text-xs">{row.from}</TableCell>
							<TableCell className="font-mono text-xs">
								<span className="inline-flex items-center gap-1">
									{row.to}
									<Icon
										aria-label={row.direction}
										className={cn(
											"size-3",
											row.direction === "up" && "text-emerald-500",
											row.direction === "down" && "text-amber-500",
											row.direction === "same" && "text-muted-foreground"
										)}
									/>
								</span>
							</TableCell>
						</TableRow>
					);
				})}
			</TableBody>
		</Table>
	);
}

function planPrice(plan: Plan, mode: GameServerDto["billing"]["mode"]): string {
	return mode === "usage"
		? `${formatRate(plan.priceHourlyCents)}/h`
		: `${formatCents(plan.priceMonthlyCents)}/mo`;
}

function PlanChoice({
	option,
	selected,
	current,
	recommended,
	billingMode,
	onSelect,
}: {
	option: PlanOption;
	selected: boolean;
	current: boolean;
	recommended: boolean;
	billingMode: GameServerDto["billing"]["mode"];
	onSelect: (plan: Plan) => void;
}) {
	const { plan, check } = option;
	const disabled = !(check.ok || current);
	const onClick = useCallback(() => onSelect(plan), [onSelect, plan]);
	const reason = check.ok || current ? undefined : check.message;
	return (
		<button
			aria-pressed={selected}
			className={cn(
				"flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors",
				"hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
				selected && "border-foreground bg-foreground/[0.04]",
				disabled && "cursor-not-allowed opacity-45 hover:border-border"
			)}
			disabled={disabled || current}
			onClick={onClick}
			title={reason}
			type="button"
		>
			<span className="flex w-full items-center justify-between gap-2">
				<span className="font-medium text-sm">{plan.name}</span>
				{current ? (
					<Badge variant="secondary">
						{plan.sellable ? "Current" : "Current · retired"}
					</Badge>
				) : null}
				{!current && recommended ? (
					<Badge variant="outline">
						<Star className="fill-current" /> Recommended
					</Badge>
				) : null}
			</span>
			<span className="font-mono text-[11px] text-muted-foreground">
				{cpuLabel(plan)} · {formatMemory(plan.memoryMb)} · {plan.volumeGb} GB
			</span>
			{billingMode === "free" ? (
				<span className="text-[11px]">
					<del className="font-mono text-muted-foreground">
						{planPrice(plan, billingMode)}
					</del>{" "}
					{FREE_PRICE_LABEL}
				</span>
			) : (
				<span className="font-mono text-[11px]">
					{planPrice(plan, billingMode)}
				</span>
			)}
			{reason ? (
				<span className="text-[11px] text-muted-foreground">{reason}</span>
			) : null}
		</button>
	);
}

/** Settings → Plan: resize the server to another plan (F6, owner only). */
export function PlanCard() {
	const { server, plan, game } = usePanel();
	const queryClient = useQueryClient();
	const [target, setTarget] = useState<Plan | null>(null);
	const [confirming, setConfirming] = useState(false);
	const options = useMemo(
		() =>
			planOptions({
				current: plan,
				game,
				location: server.location,
				plans: planChoices(plan, SELLABLE_PLAN_LIST),
			}),
		[game, plan, server.location]
	);
	const successor = retiredPlanSuccessor(plan, getPlan, server.location);
	const targetCheck = options.find((o) => o.plan.id === target?.id)?.check;
	const keepsLargerVolume = Boolean(
		targetCheck?.ok && targetCheck.keepsLargerVolume
	);
	const chooseSuccessor = useCallback(() => {
		if (successor) {
			setTarget(successor);
		}
	}, [successor]);
	const mutation = useMutation({
		mutationFn: (next: Plan) => api.changePlan(server.id, next.id),
		onError: (error) => {
			const checkoutUrl = trialUpgradeCheckoutUrl(error);
			if (checkoutUrl) {
				toast.message("Redirecting to checkout...");
				window.location.assign(checkoutUrl);
				return;
			}
			toast.error(`Plan change failed: ${errorMessage(error)}`);
		},
		onSuccess: (result, next) => {
			queryClient.setQueryData(queryKeys.server(server.id), result.server);
			queryClient.invalidateQueries({ queryKey: panelKeys.jobs(server.id) });
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			setTarget(null);
			toast.success(
				result.apply === "immediate"
					? `Switched to ${next.name}; it applies on next wake`
					: `Switching to ${next.name}…`
			);
		},
	});
	const onSelect = useCallback((next: Plan) => setTarget(next), []);
	const openConfirm = useCallback(() => setConfirming(true), []);
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!mutation.isPending) {
				setConfirming(open);
			}
		},
		[mutation.isPending]
	);
	const confirm = useCallback(() => {
		if (target) {
			mutation.mutate(target);
		}
		setConfirming(false);
	}, [mutation, target]);
	const clear = useCallback(() => setTarget(null), []);

	const pendingPlan = server.pendingPlanId
		? PLAN_LIST.find((p) => p.id === server.pendingPlanId)
		: undefined;
	const changeable = canChangePlanNow(server);
	const { mode } = server.billing;
	const needsCheckout = Boolean(server.trial) && mode === "subscription";

	return (
		<Card className="scroll-mt-32" id="plan">
			<CardHeader>
				<CardTitle>Plan</CardTitle>
				<CardDescription>
					{server.trial
						? `You're on a free trial of ${plan.name}. Pick any plan to keep the server running without limits; billing starts then.`
						: `You're on ${plan.name}. Upgrade or downgrade any time. The data disk can only grow, so plans with a smaller disk aren't offered.`}
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				{plan.sellable || server.trial ? null : (
					<Alert role="status">
						<Archive />
						<AlertTitle>
							{shortPlanName(plan)} is no longer offered to new servers
						</AlertTitle>
						{successor ? (
							<AlertDescription className="grid gap-2">
								<p>
									Your server keeps running on it. You can move to{" "}
									{successor.name} at no extra cost for the move; your data
									volume keeps its current size.
								</p>
								<Button
									className="justify-self-start"
									onClick={chooseSuccessor}
									size="xs"
									variant="outline"
								>
									Move to {successor.name}
								</Button>
							</AlertDescription>
						) : (
							<AlertDescription>
								<p>Your server keeps running on {plan.name}.</p>
							</AlertDescription>
						)}
					</Alert>
				)}
				<div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
					{options.map((option) => (
						<PlanChoice
							billingMode={mode}
							current={option.plan.id === plan.id}
							key={option.plan.id}
							onSelect={onSelect}
							option={option}
							recommended={isRecommendedPlan(option.plan, game)}
							selected={target?.id === option.plan.id}
						/>
					))}
				</div>
				{target ? (
					<DiffTable rows={planDiff(plan, target, mode, keepsLargerVolume)} />
				) : null}
				{changeable || pendingPlan ? null : (
					<p className="text-muted-foreground text-xs">
						The plan can be changed once the server is running or hibernated.
					</p>
				)}
			</CardContent>
			<CardFooter className="justify-end gap-2">
				{target ? (
					<Button onClick={clear} variant="ghost">
						Cancel
					</Button>
				) : null}
				<Button
					disabled={!(target && changeable) || mutation.isPending}
					onClick={openConfirm}
				>
					{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
					{target ? `Change to ${target.name}` : "Change plan"}
				</Button>
			</CardFooter>
			<AlertDialog onOpenChange={onOpenChange} open={confirming}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Change plan to {target?.name}?</AlertDialogTitle>
						<AlertDialogDescription>
							{target ? planChangeNotice(server, target, mode) : null}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={confirm}>
							{needsCheckout ? "Continue to checkout" : "Change plan"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}
