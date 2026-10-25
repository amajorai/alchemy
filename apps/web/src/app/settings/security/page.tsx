import { redirect } from "next/navigation";

import { routes } from "@/lib/routes";

/** The v6 plan calls it Settings → Security; it lives under Account. */
export default function SettingsSecurityPage() {
	redirect(routes.accountSecurity);
}
