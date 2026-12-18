/** Saves a log as a text file named for what wrote it and when, such as `web-a3f9c21-2026-12-11T22-40-21.000Z.log.txt`. */
export function downloadLogs(text: string, name: string | undefined) {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${name ?? "fastploy"}-${new Date().toISOString().replaceAll(":", "-")}.log.txt`;
    link.click();
    URL.revokeObjectURL(url);
}
