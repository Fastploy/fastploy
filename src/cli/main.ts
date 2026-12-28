import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_ORIGIN } from "@/shared/utils/cli-install.utils";
import type { Command, Input, Options, Result } from "./command";
import { login, logout, whoami } from "./commands/auth";
import { backupsList, backupsRestore, backupsRestoreNew, backupsRun, backupsStorage } from "./commands/backups";
import { changesDiscard, changesList } from "./commands/changes";
import { cron, cronCancel, cronRun, cronRuns } from "./commands/cron";
import { dbConnect, dbCreate } from "./commands/db";
import { deploy, plan, promote, status } from "./commands/deploy";
import { deployCancel } from "./commands/deploy-cancel";
import { envBuild, envImport, envList, envRequest, envSet, envUnset } from "./commands/env";
import { init, pull, schema, validate } from "./commands/file";
import { link, unlink } from "./commands/link";
import { logs, open } from "./commands/logs";
import { metrics } from "./commands/metrics";
import { runOnce } from "./commands/run";
import { deployHook, restart, rollback } from "./commands/service";
import { doctor, skillInstall, skillRefresh, skillShow, update } from "./commands/tools";
import {
    CLI_VERSION,
    type CliContext,
    callingAgent,
    defaultConfigDir,
    type KeyringModule,
    normalizeOrigin,
    readAccount,
    systemKeychain,
} from "./context";
import { CliError } from "./errors";
import { commandMetadata, commandReference, helpMetadata, usageWithOptions } from "./reference";
import { updateNotice } from "./update";

export const COMMANDS: Command[] = [
    login,
    logout,
    whoami,
    doctor,
    init,
    validate,
    pull,
    link,
    unlink,
    plan,
    deploy,
    deployCancel,
    status,
    changesList,
    changesDiscard,
    promote,
    rollback,
    restart,
    deployHook,
    runOnce,
    cron,
    cronRuns,
    cronRun,
    cronCancel,
    logs,
    metrics,
    open,
    envList,
    envSet,
    envUnset,
    envBuild,
    envImport,
    envRequest,
    backupsList,
    backupsRun,
    backupsRestore,
    backupsRestoreNew,
    backupsStorage,
    dbConnect,
    dbCreate,
    skillInstall,
    skillShow,
    skillRefresh,
    update,
    schema,
];

const GLOBAL = {
    options: {
        json: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        url: { type: "string" },
        help: { type: "boolean", short: "h" },
    } satisfies Options,
    help: {
        json: "Print one JSON document on standard output; progress goes to standard error",
        yes: "Accept confirmations; deleting a service still needs --confirm-delete",
        url: `Fastploy's address, or FASTPLOY_URL (the one you last logged in to, else ${DEFAULT_ORIGIN})`,
        help: "Print the help; with --json, the commands, their options and whether they change anything",
    },
};

const GLOBAL_HELP = [
    "Every command takes --json (one JSON document on standard output), --yes (accept confirmations),",
    `--url (Fastploy's address, or FASTPLOY_URL; the one you last logged in to, else ${DEFAULT_ORIGIN}) and --help.`,
    "FASTPLOY_TOKEN replaces the login, for CI and cloud agents.",
    "Exit codes: 0 success, 1 failure, 2 confirmation required, 3 not logged in or not allowed,",
    "4 a deployment failed at its build or image, 5 at its pre-deploy command, 6 at its rollout, 7 waiting timed out.",
    "fastploy help --json lists every command, its options and whether it changes anything.",
];

export function helpText() {
    const width = Math.max(...COMMANDS.map(({ name }) => name.length)) + 2;
    return [
        `Fastploy CLI ${CLI_VERSION}`,
        "",
        "Usage: fastploy <command> [options]",
        "",
        ...COMMANDS.map(({ name, summary }) => `  ${name.padEnd(width)}${summary}`),
        "",
        ...GLOBAL_HELP,
        `Docs: ${DEFAULT_ORIGIN}/docs`,
    ].join("\n");
}

function commandHelp(command: Command) {
    const options = Object.entries(command.options ?? {}).map(([name, option]) => {
        const value = option.type === "string" ? ` <${name === "confirm-delete" ? "service" : "value"}>` : "";
        return `  --${name}${value}`.padEnd(30) + (command.help?.[name] ?? "");
    });
    return [
        `Usage: ${usageWithOptions(command)}`,
        "",
        command.summary,
        ...(options.length ? ["", ...options] : []),
        "",
        ...GLOBAL_HELP,
    ].join("\n");
}

function findCommand(argv: string[]) {
    const two = COMMANDS.find(({ name }) => name === `${argv[0]} ${argv[1]}`);
    if (two) return { command: two, rest: argv.slice(2) };
    return { command: COMMANDS.find(({ name }) => name === argv[0]), rest: argv.slice(1) };
}

function split(argv: string[]) {
    const end = argv.indexOf("--");
    return end < 0 ? { own: argv, passthrough: [] } : { own: argv.slice(0, end), passthrough: argv.slice(end + 1) };
}

export function parse(command: Command, args: string[]): Input {
    const { own, passthrough } = split(args);
    try {
        const { values, positionals } = parseArgs({
            args: own,
            options: { ...GLOBAL.options, ...command.options },
            allowPositionals: true,
            strict: true,
        });
        return { values, positionals, passthrough };
    } catch (error) {
        throw new CliError(`${(error as Error).message} Run fastploy ${command.name} --help.`, "usage");
    }
}

async function readStdin() {
    if (process.stdin.isTTY) return "";
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
}

async function prompt(question: string, options: { hidden?: boolean } = {}) {
    const reader = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    if (options.hidden) {
        // readline echoes each key through this method; after the question, echo nothing.
        const echo = reader as unknown as { _writeToOutput(text: string): void };
        let asked = false;
        echo._writeToOutput = (text) => {
            if (!asked) process.stderr.write(text);
            asked = true;
        };
    }
    try {
        return await reader.question(question);
    } finally {
        reader.close();
        if (options.hidden) process.stderr.write("\n");
    }
}

/** Without a shell that could read it as a command. */
function openUrl(url: string) {
    if (!/^https?:\/\//.test(url)) return Promise.resolve(false);
    const [command, args] =
        process.platform === "darwin"
            ? ["open", [url]]
            : process.platform === "win32"
              ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
              : ["xdg-open", [url]];
    return new Promise<boolean>((resolve) => {
        const child = spawn(command, args, { stdio: "ignore", detached: true });
        child.on("error", () => resolve(false));
        child.on("spawn", () => {
            child.unref();
            resolve(true);
        });
    });
}

function exec(command: string, args: string[]) {
    const windows = process.platform === "win32";
    return spawnSync(command, windows ? args.map((arg) => `"${arg}"`) : args, {
        stdio: ["ignore", 2, 2],
        shell: windows,
    }).status;
}

const KEYRING_MODULE = "@napi-rs/keyring";

export async function createContext(values: Input["values"], overrides: Partial<CliContext> = {}): Promise<CliContext> {
    const env = overrides.env ?? process.env;
    const home = overrides.home ?? homedir();
    const configDir = overrides.configDir ?? defaultConfigDir(env, home);
    const account = await readAccount(configDir);
    const url = typeof values.url === "string" ? values.url : undefined;
    const json = values.json === true;
    return {
        cwd: process.cwd(),
        env,
        json,
        // Coding agents and CI jobs can run the CLI in a terminal too, where a question would wait forever: a
        // confirmation exits 2 and a choice returns `error.choices` for them, as with --json.
        interactive: !json && !!process.stdin.isTTY && !!process.stderr.isTTY && !callingAgent(env),
        yes: values.yes === true,
        origin: normalizeOrigin(url ?? env.FASTPLOY_URL ?? account?.origin ?? DEFAULT_ORIGIN),
        configDir,
        home,
        platform: process.platform,
        execPath: process.execPath,
        // The build bundles the CLI into one fastploy.mjs at its package's root.
        cliDir: path.dirname(fileURLToPath(import.meta.url)),
        keychain: systemKeychain(configDir, () => import(KEYRING_MODULE) as Promise<KeyringModule>),
        fetch: globalThis.fetch,
        log: (message) => process.stderr.write(`${message}\n`),
        print: (message) => process.stdout.write(`${message}\n`),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
        readStdin,
        prompt,
        openUrl,
        exec,
        ...overrides,
    };
}

function report(json: boolean, error: unknown, write: { out(text: string): void; err(text: string): void }) {
    const failure =
        error instanceof CliError
            ? error
            : new CliError(error instanceof Error ? error.message : String(error), "internal");
    if (json)
        write.out(
            `${JSON.stringify({ error: { code: failure.code, message: failure.message, ...failure.details } }, null, 2)}\n`,
        );
    else write.err(`Error: ${failure.message}\n`);
    return failure.exitCode;
}

function immediate(argv: string[], json: boolean) {
    const show = (data: object, text: string) => (json ? JSON.stringify(data, null, 2) : text);
    if (argv[0] === "help" && argv.includes("--markdown")) return commandReference(COMMANDS, GLOBAL_HELP);
    if (!argv.length || ["help", "--help", "-h"].includes(argv[0]))
        return show(helpMetadata(COMMANDS, GLOBAL), helpText());
    if (["version", "--version", "-v"].includes(argv[0])) return show({ version: CLI_VERSION }, CLI_VERSION);
    return undefined;
}

export async function main(argv: string[], overrides: Partial<CliContext> = {}): Promise<number> {
    const write = {
        out: (text: string) => process.stdout.write(text),
        err: (text: string) => process.stderr.write(text),
    };
    const json = split(argv).own.includes("--json");
    try {
        const shown = immediate(argv, json);
        if (shown !== undefined) {
            write.out(`${shown}\n`);
            return 0;
        }
        const { command, rest } = findCommand(argv);
        if (!command) throw new CliError(`Unknown command ${argv[0]}. Run fastploy --help.`, "usage");
        const input = parse(command, rest);
        if (input.values.help) {
            write.out(`${json ? JSON.stringify(commandMetadata(command), null, 2) : commandHelp(command)}\n`);
            return 0;
        }
        const context = await createContext(input.values, overrides);
        const result: Result = await command.run(context, input);
        const output = context.json ? JSON.stringify(result.data, null, 2) : result.text;
        // A command that printed as it went, such as `fastploy run`, or ran another, such as `db connect`'s, adds nothing.
        if (output) write.out(`${output}\n`);
        const notice = context.interactive ? await updateNotice(context).catch(() => undefined) : undefined;
        if (notice) context.log(notice);
        return result.exitCode ?? 0;
    } catch (error) {
        return report(json, error, write);
    }
}
