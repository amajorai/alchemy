const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

/** CSI sequences (colors, cursor), OSC sequences (titles, links) and 2-byte escapes. */
const ANSI_PATTERN = new RegExp(
	[
		`${ESC}\\[[0-?]*[ -/]*[@-~]`,
		`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
		`${ESC}[@-Z\\\\-_]`,
	].join("|"),
	"g"
);

/** Remove ANSI color/control sequences (for copying or downloading logs as plain text). */
export function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}
