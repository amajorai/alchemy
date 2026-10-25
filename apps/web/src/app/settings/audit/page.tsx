import { redirect } from "next/navigation";

import { routes } from "@/lib/routes";

/** The v6 plan calls it Settings → Audit; it lives under Account. */
export default function SettingsAuditPage() {
	redirect(routes.accountAudit);
}
