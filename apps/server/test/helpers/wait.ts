/**
 * Poll `condition` until it holds, failing after `timeoutMs` (v6 TEST-1:
 * no fixed sleeps before assertions). Returns the last truthy value.
 */
export async function waitFor<T>(
	condition: () => T | Promise<T>,
	{
		intervalMs = 10,
		message = "condition",
		timeoutMs = 5000,
	}: { intervalMs?: number; message?: string; timeoutMs?: number } = {}
): Promise<NonNullable<T>> {
	const deadline = Date.now() + timeoutMs;
	let last: T | undefined;
	while (Date.now() < deadline) {
		last = await condition();
		if (last) {
			return last as NonNullable<T>;
		}
		await Bun.sleep(intervalMs);
	}
	throw new Error(
		`Timed out after ${timeoutMs} ms waiting for ${message} (last: ${String(last)})`
	);
}
