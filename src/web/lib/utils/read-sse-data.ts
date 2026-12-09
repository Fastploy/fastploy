/** Yields the `data:` payload of each complete SSE frame; comments such as heartbeats are skipped. */
export async function* readSseData(chunks: AsyncIterable<string>) {
    let buffer = "";
    for await (const chunk of chunks) {
        buffer += chunk.replaceAll("\r\n", "\n");
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
            const data = frame
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).replace(/^ /, ""));
            if (data.length > 0) yield data.join("\n");
        }
    }
}
