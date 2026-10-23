"use client";
import { Button } from "@alchemy/ui/components/button";
import type { CustomerState } from "@polar-sh/sdk/models/components/customerstate";

import { authClient } from "@/lib/auth-client";

export default function Dashboard({
  customerState,
  session,
}: {
  customerState: CustomerState | null | undefined;
  session: typeof authClient.$Infer.Session;
}) {
  const hasProSubscription = (customerState?.activeSubscriptions?.length ?? 0) > 0;

  return (
    <>
      <p>Plan: {hasProSubscription ? "Pro" : "Free"}</p>
      {hasProSubscription ? (
        <Button onClick={async () => await authClient.customer.portal()}>
          Manage Subscription
        </Button>
      ) : (
        <Button onClick={async () => await authClient.checkout({ slug: "pro" })}>
          Upgrade to Pro
        </Button>
      )}
    </>
  );
}
