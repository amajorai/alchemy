import type { Metadata } from "next";

import { SiteFooter } from "@/components/site-footer";
import { SupportView } from "@/components/support-view";

export const metadata: Metadata = {
	alternates: { canonical: "/support" },
	description:
		"Get help with your Alchemy Game Cloud server: contact support, check platform status and fix common problems.",
	title: "Support",
};

export default function SupportPage() {
	return (
		<>
			<SupportView />
			<SiteFooter />
		</>
	);
}
