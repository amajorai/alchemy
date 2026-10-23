import { polarClient } from "@polar-sh/better-auth/client";
import { createAuthClient } from "better-auth/react";

import { SERVER_URL } from "@/lib/api";

export const authClient = createAuthClient({
	baseURL: SERVER_URL,
	plugins: [polarClient()],
});
