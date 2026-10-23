"use client";

import { Toaster } from "@alchemy/ui/components/sonner";
import { TooltipProvider } from "@alchemy/ui/components/tooltip";
import { useIsMobile } from "@alchemy/ui/hooks/use-mobile";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

import { ApiRequestError } from "@/lib/api";
import { TOAST_MOBILE_OFFSET, TOAST_OFFSET } from "@/lib/toast-offset";

import { ThemeProvider } from "./theme-provider";

function makeQueryClient() {
	return new QueryClient({
		defaultOptions: {
			mutations: { retry: false },
			queries: {
				refetchOnWindowFocus: true,
				retry: (failureCount, error) => {
					// Never retry auth / permission / not-found errors.
					if (
						error instanceof ApiRequestError &&
						error.status >= 400 &&
						error.status < 500
					) {
						return false;
					}
					return failureCount < 2;
				},
				staleTime: 2000,
			},
		},
	});
}

/**
 * Bottom-right on desktop, bottom-center on phones (v3 U4). The upload
 * queue floats bottom-left from md up; below md toasts are lifted above it.
 */
function AppToaster() {
	const isMobile = useIsMobile();
	return (
		<Toaster
			mobileOffset={TOAST_MOBILE_OFFSET}
			offset={TOAST_OFFSET}
			position={isMobile ? "bottom-center" : "bottom-right"}
		/>
	);
}

export default function Providers({ children }: { children: React.ReactNode }) {
	const [queryClient] = useState(makeQueryClient);
	return (
		<ThemeProvider
			attribute="class"
			defaultTheme="dark"
			disableTransitionOnChange
			enableSystem
		>
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					{children}
					<AppToaster />
				</TooltipProvider>
			</QueryClientProvider>
		</ThemeProvider>
	);
}
