import { redirect } from "next/navigation";

import { routes } from "@/lib/routes";

export default function AccountPage() {
	// v5: /account lands on Data & deletion (export, Danger zone), as docs and native link it.
	redirect(routes.accountData);
}
