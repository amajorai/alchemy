import { Button, Spinner } from "heroui-native";
import { useCallback } from "react";

import { actionLabel, type ServerAction } from "@/hooks/use-server-actions";

const VARIANTS: Record<
	ServerAction,
	"primary" | "secondary" | "outline" | "danger" | "danger-soft"
> = {
	hibernate: "outline",
	kill: "danger",
	restart: "secondary",
	start: "primary",
	stop: "danger-soft",
	wake: "primary",
};

export function ActionButton({
	action,
	disabled,
	onRun,
	pending,
}: {
	action: ServerAction;
	disabled?: boolean;
	onRun: (action: ServerAction) => void;
	pending: ServerAction | null;
}) {
	const handlePress = useCallback(() => onRun(action), [onRun, action]);
	const isPending = pending === action;
	return (
		<Button
			className="min-w-24 flex-1"
			isDisabled={disabled || pending !== null}
			onPress={handlePress}
			size="sm"
			variant={VARIANTS[action]}
		>
			{isPending ? (
				<Spinner color="default" size="sm" />
			) : (
				<Button.Label>{actionLabel(action)}</Button.Label>
			)}
		</Button>
	);
}
