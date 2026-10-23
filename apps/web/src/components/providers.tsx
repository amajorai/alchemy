"use client";

import { Toaster } from "@alchemy/ui/components/sonner";
import { TooltipProvider } from "@alchemy/ui/components/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

import { ApiRequestError } from "@/lib/api";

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
					{/* Top-center, below the sticky header: the bottom corners belong to
					    floating panels like the upload queue. */}
					<Toaster
						mobileOffset={{ top: 64 }}
						offset={{ top: 68 }}
						position="top-center"
					/>
				</TooltipProvider>
			</QueryClientProvider>
		</ThemeProvider>
	);
}
