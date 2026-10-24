import { createURL } from "expo-linking";
import { openAuthSessionAsync } from "expo-web-browser";
import { Button, Card, Spinner, useToast } from "heroui-native";
import { useCallback, useState } from "react";
import { Text, View } from "react-native";

import { AccountData } from "@/components/account-data";
import { Container } from "@/components/container";
import { SignIn } from "@/components/sign-in";
import { SignUp } from "@/components/sign-up";
import { authClient } from "@/lib/auth-client";

export default function AccountScreen() {
	const { data: session } = authClient.useSession();
	const { toast } = useToast();
	const [opening, setOpening] = useState(false);

	const signOut = useCallback(async () => {
		await authClient.signOut();
	}, []);

	const openPortal = useCallback(async () => {
		setOpening(true);
		try {
			const returnUrl = createURL("/account");
			const { data, error } = await authClient.customer.portal({
				redirect: false,
			});
			if (error || !data?.url) {
				toast.show({
					description:
						error?.message ?? "Billing is not enabled on this server.",
					label: "Billing portal unavailable",
					variant: "danger",
				});
				return;
			}
			await openAuthSessionAsync(data.url, returnUrl);
		} finally {
			setOpening(false);
		}
	}, [toast]);

	if (!session?.user) {
		return (
			<Container className="gap-4 p-6">
				<SignIn />
				<SignUp />
			</Container>
		);
	}

	return (
		<Container className="p-6">
			<View className="gap-4">
				<Card className="gap-4 p-4" variant="secondary">
					<View>
						<Text className="font-semibold text-foreground text-lg">
							{session.user.name}
						</Text>
						<Text className="text-muted text-sm">{session.user.email}</Text>
					</View>
					<Text className="text-muted text-sm">
						Subscriptions, invoices and payment methods are managed in the Polar
						customer portal.
					</Text>
					<View className="gap-3">
						<Button
							isDisabled={opening}
							onPress={openPortal}
							variant="secondary"
						>
							{opening ? (
								<Spinner color="default" size="sm" />
							) : (
								<Button.Label>Manage billing</Button.Label>
							)}
						</Button>
						<Button onPress={signOut} variant="danger-soft">
							<Button.Label>Sign out</Button.Label>
						</Button>
					</View>
				</Card>
				<AccountData email={session.user.email} userId={session.user.id} />
			</View>
		</Container>
	);
}
