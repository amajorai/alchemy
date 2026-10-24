import type { Metadata } from "next";

import { InviteView } from "./invite-view";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = {
	robots: NO_INDEX,
	title: "Server invitation",
};

export default async function InvitePage({
	params,
}: {
	params: Promise<{ token: string }>;
}) {
	const { token } = await params;
	return <InviteView token={decodeURIComponent(token)} />;
}
