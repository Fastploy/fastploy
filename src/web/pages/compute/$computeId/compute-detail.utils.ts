/** The output events of an asciicast v2 recording, skipping its header and any unreadable line. */
export function recordingOutput(recording: string) {
    return recording
        .split("\n")
        .slice(1)
        .flatMap((line) => {
            try {
                const event = JSON.parse(line) as [number, string, string];
                return event[1] === "o" ? [event[2]] : [];
            } catch {
                return [];
            }
        });
}
