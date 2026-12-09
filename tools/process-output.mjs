export function captureProcessOutput(child) {
    const output = { stdout: "", stderr: "" };
    for (const channel of ["stdout", "stderr"]) {
        child[channel]?.on("data", (chunk) => {
            output[channel] += chunk;
        });
    }
    return output;
}
