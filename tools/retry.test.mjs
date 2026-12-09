import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { backoffSeconds, isTransientFailure, parseArguments, retry } from "./retry.mjs";

/** A command that fails with `message` until it has run `failures` times, counting its runs in a file. */
async function flaky(context, { failures, message, earlier = "", hangFirst = false }) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fp-retry-"));
    context.onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
    const counter = path.join(directory, "runs");
    await fs.writeFile(counter, "0");
    const script = `
        const fs = require("node:fs");
        const runs = Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) + 1;
        fs.writeFileSync(${JSON.stringify(counter)}, String(runs));
        const input = fs.readFileSync(0, "utf8");
        if (input) process.stdout.write("read " + input.length + " bytes\\n");
        // A recovered error, then the work the command went on with.
        if (${JSON.stringify(earlier)}) process.stderr.write(${JSON.stringify(earlier)} + "\\n" + "#5 layer done\\n".repeat(20));
        if (${hangFirst} && runs === 1) setInterval(() => {}, 1000);
        else if (runs <= ${failures}) { process.stderr.write(${JSON.stringify(message)} + "\\n"); process.exit(1); }
    `;
    return { command: [process.execPath, "-e", script], runs: async () => Number(await fs.readFile(counter, "utf8")) };
}

function quiet() {
    const lines = [];
    const sleeps = [];
    return {
        lines,
        sleeps,
        options: {
            log: (line) => lines.push(line),
            sleep: async (seconds) => sleeps.push(seconds),
            stdout: { write: () => true },
            stderr: { write: () => true },
        },
    };
}

test("recognises the registry and network failures that pass on their own", () => {
    for (const output of [
        'Error response from daemon: Get "https://ghcr.io/v2/": net/http: TLS handshake timeout',
        'failed to do request: Head "https://ghcr.io/v2/fastploy/fastploy/blobs/sha256:abc": dial tcp 140.82.1.1:443: i/o timeout',
        "error: failed to push ghcr.io/fastploy/fastploy:1.2.3: unexpected status from PUT request: 502 Bad Gateway",
        "received unexpected HTTP status: 503 Service Unavailable",
        "read tcp 10.0.0.2:5000->140.82.1.1:443: read: connection reset by peer",
        "dial tcp: lookup ghcr.io: Temporary failure in name resolution",
        "toomanyrequests: retry later",
        "curl: (28) Operation timed out after 120000 milliseconds",
        "HTTP 504: Gateway Timeout (https://api.github.com/repos/Fastploy/fastploy/pulls)",
        "context deadline exceeded",
        "write: broken pipe",
        "TypeError: fetch failed",
        "Error: read ECONNRESET",
        "Error: getaddrinfo EAI_AGAIN vault.zeeli.dev",
        "ConnectTimeoutError: Connect Timeout Error (attempted address: vault.zeeli.dev:443, timeout: 10000ms) UND_ERR_CONNECT_TIMEOUT",
    ])
        expect(isTransientFailure(output), output).toBe(true);
    for (const output of [
        "Error response from daemon: denied: permission_denied: write_package",
        "unauthorized: authentication required",
        'ERROR: failed to solve: process "/bin/sh -c yarn build" did not complete successfully: exit code: 1',
        "",
    ])
        expect(isTransientFailure(output), output).toBe(false);
});

test("reads the options before -- and the command after it, with defaults for what is left out", () => {
    expect(parseArguments(["--", "docker", "push", "--quiet"])).toEqual({
        attempts: 5,
        delaySeconds: 10,
        timeoutSeconds: 600,
        stdin: false,
        command: ["docker", "push", "--quiet"],
    });
    expect(
        parseArguments(["--attempts", "3", "--delay", "0", "--timeout", "1.5", "--stdin", "--", "docker", "login"]),
    ).toEqual({ attempts: 3, delaySeconds: 0, timeoutSeconds: 1.5, stdin: true, command: ["docker", "login"] });
});

test("refuses a missing command and every option it cannot use", () => {
    for (const argv of [[], ["docker", "push"], ["--attempts", "3", "--"]])
        expect(() => parseArguments(argv), argv.join(" ")).toThrow("Usage: node tools/retry.mjs");
    expect(() => parseArguments(["--retries", "3", "--", "true"])).toThrow("Unknown option --retries.");
    for (const attempts of ["0", "11", "2.5", "many"])
        expect(() => parseArguments(["--attempts", attempts, "--", "true"]), attempts).toThrow(
            "--attempts must be a whole number from 1 to 10.",
        );
    expect(() => parseArguments(["--delay", "-1", "--", "true"])).toThrow("--delay must be a number of seconds.");
    expect(() => parseArguments(["--delay", "soon", "--", "true"])).toThrow("--delay must be a number of seconds.");
    expect(() => parseArguments(["--timeout", "0", "--", "true"])).toThrow("--timeout must be a number of seconds.");
});

test("waits longer before each attempt, up to a limit", () => {
    expect([1, 2, 3, 4, 5].map((attempt) => backoffSeconds(attempt, 10))).toEqual([10, 20, 40, 80, 120]);
});

test("retries a transient failure with backoff and replays the same input to every attempt", async (context) => {
    const { command, runs } = await flaky(context, { failures: 2, message: "net/http: TLS handshake timeout" });
    const { lines, sleeps, options } = quiet();
    const code = await retry(command, { attempts: 5, delaySeconds: 3, input: Buffer.from("token"), ...options });
    expect(code).toBe(0);
    expect(await runs()).toBe(3);
    expect(sleeps).toEqual([3, 6]);
    expect(lines).toEqual([
        "A network or registry error stopped the command (attempt 1 of 5); retrying in 3 s.",
        "A network or registry error stopped the command (attempt 2 of 5); retrying in 6 s.",
    ]);
});

test("stops after the last attempt with the command's exit code", async (context) => {
    const { command, runs } = await flaky(context, { failures: 9, message: "dial tcp: i/o timeout" });
    const { lines, options } = quiet();
    expect(await retry(command, { attempts: 3, delaySeconds: 1, ...options })).toBe(1);
    expect(await runs()).toBe(3);
    expect(lines.at(-1)).toBe("The command failed 3 times; giving up.");
});

test("never repeats a failure that is not a network error", async (context) => {
    const { command, runs } = await flaky(context, { failures: 1, message: "denied: permission_denied" });
    const { lines, sleeps, options } = quiet();
    expect(await retry(command, { attempts: 5, delaySeconds: 1, ...options })).toBe(1);
    expect(await runs()).toBe(1);
    expect(sleeps).toEqual([]);
    expect(lines).toEqual([]);
});

test("passes the command's output through as it runs", async (context) => {
    const { command } = await flaky(context, { failures: 0, message: "" });
    const written = [];
    const { options } = quiet();
    const code = await retry(command, {
        input: Buffer.from("abc"),
        ...options,
        stdout: { write: (chunk) => written.push(String(chunk)) },
    });
    expect(code).toBe(0);
    expect(written.join("")).toBe("read 3 bytes\n");
});

test("judges a failure by the command's last lines, not by a network error it recovered from earlier", async (context) => {
    const { command, runs } = await flaky(context, {
        failures: 1,
        earlier: "TypeError: fetch failed (retrying)",
        message: "denied: permission_denied: write_package",
    });
    const { sleeps, options } = quiet();
    expect(await retry(command, { attempts: 5, delaySeconds: 1, ...options })).toBe(1);
    expect(await runs()).toBe(1);
    expect(sleeps).toEqual([]);
});

// The limit leaves a loaded CI machine seconds to start the second, quick attempt.
test("stops an attempt that hangs past its time limit and tries again", { timeout: 30_000 }, async (context) => {
    const { command, runs } = await flaky(context, { failures: 0, message: "", hangFirst: true });
    const { lines, options } = quiet();
    expect(await retry(command, { attempts: 3, delaySeconds: 1, timeoutSeconds: 5, ...options })).toBe(0);
    expect(await runs()).toBe(2);
    expect(lines).toEqual(["The command ran longer than 5 s (attempt 1 of 3); retrying in 1 s."]);
});
