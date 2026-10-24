"use client";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
import type { Route } from "next";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
	type ComponentProps,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import {
	discardPrompt,
	isPlainLeftClick,
	NavigationGuardRegistry,
} from "@/lib/panel/navigation-guard";

import {
	PanelNavigationContext,
	type PanelNavigationValue,
	usePanelNavigation,
} from "./panel-context";

interface PendingConfirm {
	labels: string[];
	resolve: (proceed: boolean) => void;
}

/**
 * Owns the unsaved-changes registry of the server panel (F7e): guarded tab
 * links, `navigate()` and the browser back/forward buttons all ask the user
 * before discarding edits.
 */
export function PanelNavigationProvider({ children }: { children: ReactNode }) {
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const registryRef = useRef(new NavigationGuardRegistry());
	const [pending, setPending] = useState<PendingConfirm | null>(null);
	const pendingRef = useRef<PendingConfirm | null>(null);

	const confirmNavigation = useCallback((): Promise<boolean> => {
		const labels = registryRef.current.dirtyLabels();
		if (labels.length === 0) {
			return Promise.resolve(true);
		}
		pendingRef.current?.resolve(false);
		return new Promise<boolean>((resolve) => {
			const next = { labels, resolve };
			pendingRef.current = next;
			setPending(next);
		});
	}, []);

	const settle = useCallback((proceed: boolean) => {
		const { current } = pendingRef;
		pendingRef.current = null;
		setPending(null);
		current?.resolve(proceed);
	}, []);

	const navigate = useCallback(
		(href: string) => {
			confirmNavigation().then((proceed) => {
				if (proceed) {
					router.push(href as Route);
				}
			});
		},
		[confirmNavigation, router]
	);

	const registerNavigationGuard = useCallback(
		(id: string, isDirty: () => boolean, label: string) =>
			registryRef.current.register(id, { isDirty, label }),
		[]
	);

	// Browser back/forward: a capturing popstate listener runs before the
	// router's own listener, so a dirty editor can veto the navigation by
	// restoring the entry we were on and asking first.
	const snapshotRef = useRef<{ state: unknown; url: string } | null>(null);
	const search = searchParams.toString();
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-snapshot after every client navigation.
	useEffect(() => {
		snapshotRef.current = {
			state: window.history.state,
			url: window.location.href,
		};
	}, [pathname, search]);

	useEffect(() => {
		let bypass = false;
		const onPopState = (event: PopStateEvent) => {
			if (bypass) {
				bypass = false;
				return;
			}
			const snapshot = snapshotRef.current;
			if (!(snapshot && registryRef.current.blocking())) {
				return;
			}
			event.stopImmediatePropagation();
			window.history.pushState(snapshot.state, "", snapshot.url);
			confirmNavigation().then((proceed) => {
				if (proceed) {
					bypass = true;
					window.history.back();
				}
			});
		};
		window.addEventListener("popstate", onPopState, true);
		return () => window.removeEventListener("popstate", onPopState, true);
	}, [confirmNavigation]);

	const value = useMemo<PanelNavigationValue>(
		() => ({ confirmNavigation, navigate, registerNavigationGuard }),
		[confirmNavigation, navigate, registerNavigationGuard]
	);
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!open) {
				settle(false);
			}
		},
		[settle]
	);
	const discard = useCallback(() => settle(true), [settle]);

	return (
		<PanelNavigationContext.Provider value={value}>
			{children}
			<AlertDialog onOpenChange={onOpenChange} open={pending !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{discardPrompt(pending?.labels ?? [])}
						</AlertDialogTitle>
						<AlertDialogDescription>
							Your edits haven't been saved and will be lost if you leave this
							page.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Keep editing</AlertDialogCancel>
						<AlertDialogAction onClick={discard} variant="destructive">
							Discard
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</PanelNavigationContext.Provider>
	);
}

/** Register an unsaved-changes guard while `dirty` is true. */
export function useUnsavedChangesGuard(
	id: string,
	dirty: boolean,
	label: string
) {
	const { registerNavigationGuard } = usePanelNavigation();
	const dirtyRef = useRef(dirty);
	useEffect(() => {
		dirtyRef.current = dirty;
	}, [dirty]);
	useEffect(() => {
		if (!dirty) {
			return;
		}
		return registerNavigationGuard(id, () => dirtyRef.current, label);
	}, [dirty, id, label, registerNavigationGuard]);
}

/** A next/link that asks before discarding unsaved panel edits. */
export function GuardedLink({
	href,
	onClick,
	...props
}: Omit<ComponentProps<typeof Link>, "href"> & { href: string }) {
	const { navigate } = usePanelNavigation();
	const handleClick = useCallback(
		(event: React.MouseEvent<HTMLAnchorElement>) => {
			onClick?.(event);
			if (!isPlainLeftClick(event)) {
				return;
			}
			event.preventDefault();
			navigate(href);
		},
		[href, navigate, onClick]
	);
	return <Link {...props} href={href as Route} onClick={handleClick} />;
}
