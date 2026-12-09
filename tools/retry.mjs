#!/usr/bin/env node
/**
 * Runs a command again when a network or registry error stopped it, with a growing wait between attempts:
 *
 *   node tools/retry.mjs [--attempts N] [--delay SECONDS] [--timeout SECONDS] [--stdin] -- COMMAND [ARGUMENT...]
 *
 * Only a failure whose last lines of output name a transient error (a TLS handshake or connection timeout, a reset connection,
 * a failed lookup, a 5xx or rate-limit answer) is retried; any other failure ends at once with the command's exit
 * code, so a wrong credential or a broken build fails as fast as before. An attempt that runs longer than `--timeout`
 * (default ten minutes) is stopped and counts as transient. Use it only for commands that are safe to
 * run twice: a login, a pull, a push of content-addressed images, an upload that replaces what it wrote.
 * `--stdin` reads standard input once and gives the same bytes to every attempt, for `docker login --password-stdin`;
 * they are never printed.
 */
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const TRANSIENT = [
    /TLS handshake timeout/i,
    /i\/o timeout/i,
    /connection (reset|refused|timed out)/i,
    /context deadline exceeded/i,
    /unexpected EOF/i,
    /: EOF\b/,
    /temporary failure in name resolution/i,
    /no such host/i,
    /server misbehaving/i,
    /network is unreachable/i,
    /broken pipe/i,
    /handshake (timeout|failed)/i,
    /net\/http: request canceled/i,
    /\b(500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)\b/i,
    /\bHTTP 5\d\d\b/,
    /too ?many ?requests/i,
    /Could not resolve host|Failed to connect to|Operation timed out|Empty reply from server|SSL connect error/,
    /\bfetch failed\b/,
    /\bE(CONNRESET|CONNREFUSED|TIMEDOUT|AI_AGAIN|PIPE|NETUNREACH)\b/,
    /\bUND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)\b/,
];
const KEPT_OUTPUT_BYTES = 64 * 1024;
/** The lines a failure is judged by: a tool that recovered from a network error earlier failed for another reason. */
const JUDGED_LINES = 15;
const MAX_WAIT_SECONDS = 120;
const KILL_GRACE_MS = 5_000;

export function isTransientFailure(output) {
    const last = output.trimEnd().split("\n").slice(-JUDGED_LINES).join("\n");
    return TRANSIENT.some((pattern) => pattern.test(last));
}

/** Seconds to wait after failed attempt `attempt` (1-based): doubling from `delaySeconds`, at most two minutes. */
export const backoffSeconds = (attempt, delaySeconds) => Math.min(delaySeconds * 2 ** (attempt - 1), MAX_WAIT_SECONDS);

/**
 * One run of the command, its output passed through and its tail kept to tell a transient failure apart. It is
 * stopped after `timeoutSeconds`, with SIGKILL when SIGTERM does not end it.
 */
function runOnce([command, ...args], { input, stdout, stderr, timeoutSeconds }) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
        }, timeoutSeconds * 1000);
        let tail = "";
        const keep = (stream) => (chunk) => {
            stream.write(chunk);
            tail = (tail + chunk.toString("utf8")).slice(-KEPT_OUTPUT_BYTES);
        };
        child.stdout.on("data", keep(stdout));
        child.stderr.on("data", keep(stderr));
        child.on("error", reject);
        child.on("close", (code, signal) => {
            clearTimeout(timer);
            resolve({ code: code ?? (signal ? 1 : 0), output: tail, timedOut });
        });
        if (input) child.stdin.end(input);
    });
}

export async function retry(
    command,
    {
        attempts = 5,
        delaySeconds = 10,
        timeoutSeconds = 600,
        input,
        log = (line) => console.error(line),
        sleep = (seconds) => delay(seconds * 1000),
        stdout = process.stdout,
        stderr = process.stderr,
    } = {},
) {
    for (let attempt = 1; ; attempt++) {
        const { code, output, timedOut } = await runOnce(command, { input, stdout, stderr, timeoutSeconds });
        if (code === 0 || !(timedOut || isTransientFailure(output))) return code;
        if (attempt >= attempts) {
            log(`The command failed ${attempts} times; giving up.`);
            return code;
        }
        const wait = backoffSeconds(attempt, delaySeconds);
        const cause = timedOut
            ? `The command ran longer than ${timeoutSeconds} s`
            : "A network or registry error stopped the command";
        log(`${cause} (attempt ${attempt} of ${attempts}); retrying in ${wait} s.`);
        await sleep(wait);
    }
}

/** The options and command of `node tools/retry.mjs`, checked: a missing command or an unusable option throws. */
export function parseArguments(argv) {
    const separator = argv.indexOf("--");
    if (separator === -1 || separator === argv.length - 1) {
        throw new Error(
            "Usage: node tools/retry.mjs [--attempts N] [--delay SECONDS] [--timeout SECONDS] [--stdin] -- COMMAND [ARGUMENT...]",
        );
    }
    const options = { attempts: 5, delaySeconds: 10, timeoutSeconds: 600, stdin: false };
    const flags = argv.slice(0, separator);
    for (let index = 0; index < flags.length; index++) {
        const flag = flags[index];
        if (flag === "--stdin") options.stdin = true;
        else if (flag === "--attempts") options.attempts = Number(flags[++index]);
        else if (flag === "--delay") options.delaySeconds = Number(flags[++index]);
        else if (flag === "--timeout") options.timeoutSeconds = Number(flags[++index]);
        else throw new Error(`Unknown option ${flag}.`);
    }
    if (!(Number.isInteger(options.attempts) && options.attempts >= 1 && options.attempts <= 10)) {
        throw new Error("--attempts must be a whole number from 1 to 10.");
    }
    if (!(options.delaySeconds >= 0)) throw new Error("--delay must be a number of seconds.");
    if (!(options.timeoutSeconds > 0)) throw new Error("--timeout must be a number of seconds.");
    return { ...options, command: argv.slice(separator + 1) };
}

async function readStandardInput() {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks);
}

if (import.meta.main) {
    const { command, stdin, ...options } = parseArguments(process.argv.slice(2));
    const input = stdin ? await readStandardInput() : undefined;
    process.exitCode = await retry(command, { ...options, input });
}
