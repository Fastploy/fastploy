import { loadRuntimeEnvironment } from "./platform-config";

try {
    loadRuntimeEnvironment();
} catch (error) {
    // Runs before the console writes JSON (src/main.ts), so a configuration error gets its record here.
    if (process.env.FP_LOG_FORMAT !== "json") throw error;
    const msg = `[Config] ${error instanceof Error ? error.message : String(error)}`;
    process.stderr.write(
        `${JSON.stringify({ time: new Date().toISOString(), level: "error", role: process.env.FP_ROLE || "all", msg })}\n`,
    );
    process.exit(1);
}
