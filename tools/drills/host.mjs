// Runs commands on the test-bed host for the drill tools (guest.mjs, net.mjs). The jobs run as the
// runner user, which is in incus-admin; the two host commands that need root (detaching a loop device, activating a
// logical volume) go through sudo and a helper test-bed.sh installs, which refuses anything else.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const asRoot = "/usr/local/lib/fastploy-drill/as-root";

/** The argument vector for a command, through sudo and the helper when it needs root and this process is not root. */
export function commandLine(command, args, { root = false, uid = process.getuid?.() } = {}) {
    return root && uid !== 0 ? ["sudo", ["-n", asRoot, command, ...args]] : [command, args];
}

/** Runs a command and returns its standard output. Rejects with the command and its standard error on failure. */
export function run(command, args, { input, root = false } = {}) {
    const [file, argv] = commandLine(command, args, { root });
    return new Promise((resolve, reject) => {
        const child = spawn(file, argv, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
            stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
            stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0) resolve(stdout);
            else reject(new Error(`${[file, ...argv].join(" ")} exited with ${code}: ${stderr.trim()}`));
        });
        if (input !== undefined) child.stdin.end(input);
    });
}

/** Runs a command with this process's standard streams and resolves with its exit code. */
export function runInteractive(command, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: "inherit" });
        child.on("error", reject);
        child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
    });
}

/** Reads the Incus API as JSON through the CLI, which is already authorised for the runner user. */
export async function incusQuery(path) {
    return JSON.parse(await run("incus", ["query", path]));
}

/** Waits until check() returns a value other than undefined, or throws after the timeout. */
export async function waitFor(what, check, { timeoutMs = 120_000, intervalMs = 1_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value !== undefined) return value;
        if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs / 1000} s waiting for ${what}.`);
        await sleep(intervalMs);
    }
}

/** Runs a CLI's main function, printing a failure without a stack trace and exiting with its code. */
export function runMain(main) {
    main(process.argv.slice(2)).then(
        (code) => {
            process.exitCode = code ?? 0;
        },
        (error) => {
            console.error(error instanceof UsageError ? `${error.message}\n\n${error.usage}` : error.message);
            process.exitCode = error instanceof UsageError ? 2 : 1;
        },
    );
}

/** A mistake in the command line: printed with the tool's usage, exit code 2. */
export class UsageError extends Error {
    constructor(message, usage) {
        super(message);
        this.usage = usage;
    }
}
