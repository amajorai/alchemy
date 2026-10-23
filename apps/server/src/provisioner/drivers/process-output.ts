const TRAILING_CR = /\r$/;

/** Read a byte stream line by line (UTF-8), calling `onLine` for each complete line. */
export async function pipeLines(
	stream: ReadableStream<Uint8Array> | null | undefined,
	onLine: (line: string) => void
): Promise<void> {
	if (!stream) {
		return;
	}
	const decoder = new TextDecoder();
	let buffer = "";
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			let index = buffer.indexOf("\n");
			while (index >= 0) {
				onLine(buffer.slice(0, index).replace(TRAILING_CR, ""));
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) {
			onLine(buffer);
		}
	} catch {
		// Stream closed abruptly (process killed).
	} finally {
		reader.releaseLock();
	}
}
