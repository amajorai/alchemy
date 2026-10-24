/**
 * Per-user cap on concurrent multipart uploads (F7a). `acquire` returns a
 * release function, or null when the user already holds `max` slots.
 */
export class UploadSlots {
	private readonly active = new Map<string, number>();
	private readonly max: number;

	constructor(max: number) {
		this.max = max;
	}

	acquire(userId: string): (() => void) | null {
		const current = this.active.get(userId) ?? 0;
		if (current >= this.max) {
			return null;
		}
		this.active.set(userId, current + 1);
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			const now = (this.active.get(userId) ?? 1) - 1;
			if (now <= 0) {
				this.active.delete(userId);
			} else {
				this.active.set(userId, now);
			}
		};
	}

	inUse(userId: string): number {
		return this.active.get(userId) ?? 0;
	}
}
