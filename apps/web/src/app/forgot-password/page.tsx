import type { Metadata } from "next";

import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { NO_INDEX } from "@/lib/site";

export const metadata: Metadata = {
	robots: NO_INDEX,
	title: "Reset your password",
};

export default function ForgotPasswordPage() {
	return <ForgotPasswordForm />;
}
