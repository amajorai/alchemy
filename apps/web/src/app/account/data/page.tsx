import type { Metadata } from "next";

import { AccountDataView } from "@/components/account/data-view";

export const metadata: Metadata = { title: "Your data" };

export default function AccountDataPage() {
	return <AccountDataView />;
}
