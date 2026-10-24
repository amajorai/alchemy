import type { GameId } from "@alchemy/shared/games";
import type { Plan, PlanId } from "@alchemy/shared/plans";
import { Chip, Surface } from "heroui-native";
import { Text, View } from "react-native";

import {
	type BillingModeView,
	isRecommendedPlan,
	planPriceLabel,
	planSpecs,
	plansForServer,
} from "@/lib/plans";

function PlanRow({
	current,
	mode,
	plan,
	recommended,
}: {
	current: boolean;
	mode: BillingModeView;
	plan: Plan;
	recommended: boolean;
}) {
	const price = planPriceLabel(plan, mode);
	const retired = !plan.sellable;
	const badges = [
		current ? "current plan" : null,
		recommended ? "recommended" : null,
		retired ? "no longer offered" : null,
	]
		.filter(Boolean)
		.join(", ");
	return (
		<View
			accessibilityLabel={`${plan.name}, ${planSpecs(plan)}, ${price}${badges ? `, ${badges}` : ""}`}
			className="flex-row items-center justify-between gap-3 py-2"
		>
			<View className="flex-1 gap-0.5">
				<View className="flex-row flex-wrap items-center gap-2">
					<Text className="font-medium text-foreground text-sm">
						{plan.name}
					</Text>
					{current ? (
						<Chip color="default" size="sm" variant="secondary">
							<Chip.Label>Current</Chip.Label>
						</Chip>
					) : null}
					{recommended ? (
						<Chip color="accent" size="sm" variant="soft">
							<Chip.Label>Recommended</Chip.Label>
						</Chip>
					) : null}
					{retired ? (
						<Chip color="warning" size="sm" variant="soft">
							<Chip.Label>Retired</Chip.Label>
						</Chip>
					) : null}
				</View>
				<Text className="text-muted text-xs">{planSpecs(plan)}</Text>
			</View>
			<Text
				className={
					mode === "free"
						? "text-muted text-xs"
						: "font-medium text-foreground text-sm"
				}
			>
				{price}
			</Text>
		</View>
	);
}

/**
 * Plans on sale that run a game, cheapest first (v3 U1), with the game's
 * recommended plan and the current plan marked; a retired current plan
 * (v5 B1) is listed too, marked "Retired". Read only: plan changes happen
 * in the web panel.
 */
export function PlanList({
	currentPlanId,
	gameId,
	mode,
}: {
	currentPlanId: PlanId | null;
	gameId: GameId;
	mode: BillingModeView;
}) {
	const plans = plansForServer(gameId, currentPlanId);
	return (
		<Surface className="rounded-lg px-4 py-2" variant="secondary">
			{plans.map((plan) => (
				<PlanRow
					current={plan.id === currentPlanId}
					key={plan.id}
					mode={mode}
					plan={plan}
					recommended={isRecommendedPlan(plan, gameId)}
				/>
			))}
		</Surface>
	);
}
