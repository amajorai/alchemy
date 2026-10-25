import type { Metadata } from "next";

import { SessionsCard } from "@/components/account/sessions-card";
import { TwoFactorCard } from "@/components/account/two-factor-card";

export const metadata: Metadata = { title: "Security" };

/** Account → Security (v6 L8): two-factor authentication and sessions. */
export default function SecurityPage() {
	return (
		<div className="grid gap-12">
			<TwoFactorCard />
			<SessionsCard />
		</div>
	);
}
