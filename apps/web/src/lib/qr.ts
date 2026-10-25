import { toQR } from "toqr";

/** Light modules around the code, as the QR spec requires. */
export const QR_QUIET_ZONE = 4;

export interface QrSvg {
	/** One SVG path with a 1×1 square per dark module (quiet zone included). */
	path: string;
	/** Side of the square viewBox, in modules. */
	size: number;
}

/**
 * SVG path of a square module matrix (row-major, 1 = dark), shifted by the
 * quiet zone. Horizontal runs are merged so the path stays short.
 */
export function qrPathFromModules(modules: ArrayLike<number>): QrSvg {
	const side = Math.round(Math.sqrt(modules.length));
	if (side * side !== modules.length || side === 0) {
		throw new Error("QR module matrix must be square");
	}
	const parts: string[] = [];
	for (let y = 0; y < side; y += 1) {
		let x = 0;
		while (x < side) {
			if (modules[y * side + x]) {
				const start = x;
				while (x < side && modules[y * side + x]) {
					x += 1;
				}
				parts.push(
					`M${start + QR_QUIET_ZONE} ${y + QR_QUIET_ZONE}h${x - start}v1h-${x - start}z`
				);
			} else {
				x += 1;
			}
		}
	}
	return { path: parts.join(""), size: side + QR_QUIET_ZONE * 2 };
}

/** QR code of `text` (byte mode, error correction M) as SVG path data. */
export function qrSvg(text: string): QrSvg {
	return qrPathFromModules(toQR(text));
}
