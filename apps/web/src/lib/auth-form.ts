/** Field meta as TanStack Form keeps it (only the parts used here). */
type FieldMetaMap = Partial<Record<string, { errors?: readonly unknown[] }>>;

/**
 * The first field in `order` that has validation errors (v3 U6: focus moves
 * there after a failed submit). Null when the form is valid.
 */
export function firstInvalidField<T extends string>(
	order: readonly T[],
	fieldMeta: FieldMetaMap
): T | null {
	for (const name of order) {
		const errors = fieldMeta[name]?.errors ?? [];
		if (errors.some(Boolean)) {
			return name;
		}
	}
	return null;
}

/** Message for a failed Better Auth call, with a generic fallback. */
export function authErrorMessage(
	error: { message?: string | null; statusText?: string | null } | null,
	fallback = "Something went wrong. Please try again."
): string {
	const message = error?.message?.trim() || error?.statusText?.trim();
	return message || fallback;
}
