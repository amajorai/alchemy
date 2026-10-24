import { Surface } from "heroui-native";
import { Text, View } from "react-native";

import { useCatalogBillingMode } from "@/hooks/use-waker-locations";
import { planPriceLabel, planSpecs, recommendedOffers } from "@/lib/plans";

/** The recommended plan of every game (v3 U1), for the empty server list. */
export function RecommendedPlans() {
	const mode = useCatalogBillingMode();
	const offers = recommendedOffers();
	return (
		<View className="w-full gap-2">
			<Text className="font-semibold text-foreground">Recommended plans</Text>
			<Surface className="rounded-lg px-4 py-2" variant="secondary">
				{offers.map((offer) => {
					const price = mode ? planPriceLabel(offer.plan, mode) : null;
					return (
						<View
							accessibilityLabel={`${offer.gameName}: ${offer.plan.name}, ${planSpecs(offer.plan)}${price ? `, ${price}` : ""}`}
							className="flex-row items-center justify-between gap-3 py-2"
							key={offer.gameId}
						>
							<View className="flex-1 gap-0.5">
								<Text className="font-medium text-foreground text-sm">
									{offer.gameName}
								</Text>
								<Text className="text-muted text-xs">
									{offer.plan.name} · {planSpecs(offer.plan)}
								</Text>
							</View>
							{price ? (
								<Text
									className={
										mode === "free"
											? "text-muted text-xs"
											: "font-medium text-foreground text-sm"
									}
								>
									{price}
								</Text>
							) : null}
						</View>
					);
				})}
			</Surface>
		</View>
	);
}
