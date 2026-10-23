/**
 * Registry of "unsaved changes" guards for the server panel (F7e). Editors
 * register a guard while they hold unsaved edits; panel navigation (tab
 * links, breadcrumbs, browser back/forward) asks the registry before leaving.
 */
export interface NavigationGuard {
	/** Returns true while there are unsaved changes. */
	isDirty: () => boolean;
	/** Human name of what would be lost, e.g. "server.properties". */
	label: string;
}

export class NavigationGuardRegistry {
	readonly #guards = new Map<string, NavigationGuard>();

	/** Register (or replace) a guard. Returns an unregister function. */
	register(id: string, guard: NavigationGuard): () => void {
		this.#guards.set(id, guard);
		return () => {
			if (this.#guards.get(id) === guard) {
				this.#guards.delete(id);
			}
		};
	}

	/** The first guard currently reporting unsaved changes, or null. */
	blocking(): NavigationGuard | null {
		for (const guard of this.#guards.values()) {
			if (guard.isDirty()) {
				return guard;
			}
		}
		return null;
	}

	/** Labels of every dirty guard (for the confirmation text). */
	dirtyLabels(): string[] {
		return [...this.#guards.values()]
			.filter((guard) => guard.isDirty())
			.map((guard) => guard.label);
	}

	get size(): number {
		return this.#guards.size;
	}
}

/** Confirmation text for the discard dialog. */
export function discardPrompt(labels: readonly string[]): string {
	if (labels.length === 0) {
		return "Discard unsaved changes?";
	}
	if (labels.length === 1) {
		return `Discard unsaved changes to ${labels[0]}?`;
	}
	return `Discard unsaved changes to ${labels.length} files?`;
}

/**
 * Whether a click on a link should be handled by client navigation (and so
 * by the guard). Modified clicks open new tabs and never lose state.
 */
export function isPlainLeftClick(event: {
	altKey: boolean;
	button: number;
	ctrlKey: boolean;
	defaultPrevented: boolean;
	metaKey: boolean;
	shiftKey: boolean;
}): boolean {
	return (
		!event.defaultPrevented &&
		event.button === 0 &&
		!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
	);
}
