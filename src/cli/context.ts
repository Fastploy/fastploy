import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_ORIGIN } from "@/shared/utils/cli-install.utils";
import { CliError, ExitCode } from "./errors";

/** Tests pass a plain object. */
export type Env = Record<string, string | undefined>;

/** A development build never reports itself as outdated. */
export const CLI_VERSION = process.env.FASTPLOY_CLI_VERSION ?? "0.0.0-dev";

/** Kept next to the key for `whoami` and `doctor`. */
type Account = { origin: string; email: string; organization: string };

/** So tests can replace any of it. */
export type CliContext = {
    cwd: string;
    env: Env;
    json: boolean;
    /** Agents and CI never get a prompt. */
    interactive: boolean;
    yes: boolean;
    origin: string;
    configDir: string;
    home: string;
    platform: NodeJS.Platform;
    /** Its npm prefix may hold a copy from before the CLI had its own directory. */
    execPath: string;
    cliDir: string;
    keychain: Keychain;
    fetch: typeof fetch;
    /** On stderr, so stdout stays one JSON document. */
    log(message: string): void;
    print(message: string): void;
    sleep(ms: number): Promise<void>;
    now(): number;
    /** For values that must not appear in the process list. */
    readStdin(): Promise<string>;
    prompt(question: string, options?: { hidden?: boolean }): Promise<string>;
    openUrl(url: string): Promise<boolean>;
    /** The program's stdout goes to stderr. */
    exec(command: string, args: string[]): number | null;
};

/** The OS keychain when it works, otherwise a file only the user can read. */
export type Keychain = {
    get(origin: string): Promise<string | undefined>;
    set(origin: string, token: string): Promise<void>;
    delete(origin: string): Promise<void>;
};

const AGENT_VARIABLES: [variable: string, agent: string][] = [
    ["CLAUDECODE", "claude-code"],
    ["CODEX_THREAD_ID", "codex"],
    ["CURSOR_AGENT", "cursor"],
    ["GEMINI_CLI", "gemini-cli"],
    ["OPENCODE", "opencode"],
    ["AMP_CURRENT_THREAD_ID", "amp"],
    ["COPILOT_AGENT", "github-copilot"],
    ["AUGMENT_AGENT", "augment"],
];

const isSet = (value?: string) => !["", "0", "false"].includes((value ?? "").trim().toLowerCase());

/**
 * `AI_AGENT` first, then an agent's own variable, else `ci` in CI. The CLI never prompts it, and names it in each
 * request's User-Agent.
 */
export function callingAgent(env: Env): string | undefined {
    const named = env.AI_AGENT?.replace(/[^\w.+-]/g, "").slice(0, 64);
    if (named && isSet(env.AI_AGENT)) return named;
    const agent = AGENT_VARIABLES.find(([variable]) => isSet(env[variable]))?.[1];
    return agent ?? (isSet(env.CI) ? "ci" : undefined);
}

export function defaultConfigDir(env: Env, home = homedir()) {
    return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "fastploy");
}

/** HTTPS, or HTTP on this machine for development. */
export function normalizeOrigin(value: string) {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new CliError(`${value} is not a URL. Use the address of Fastploy, such as ${DEFAULT_ORIGIN}.`);
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
        throw new CliError(`${url.origin} must use HTTPS.`);
    return url.origin;
}

/** `FASTPLOY_TOKEN` first, for CI and cloud agents, then the stored login. */
export async function token(context: Pick<CliContext, "env" | "keychain" | "origin">): Promise<string> {
    const fromEnv = context.env.FASTPLOY_TOKEN?.trim();
    if (fromEnv) return fromEnv;
    const stored = await context.keychain.get(context.origin);
    if (stored) return stored;
    throw new CliError(`Not logged in to ${context.origin}. Run fastploy login.`, "unauthorized", ExitCode.auth);
}

export async function readJson<T>(file: string): Promise<T | undefined> {
    try {
        return JSON.parse(await readFile(file, "utf8")) as T;
    } catch {
        return undefined;
    }
}

/** Only the user can read it, since config files sit next to credentials. */
export async function writePrivateJson(file: string, value: unknown) {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await chmod(file, 0o600);
}

export function readAccount(configDir: string) {
    return readJson<Account>(path.join(configDir, "account.json"));
}

export async function writeAccount(configDir: string, account: Account | undefined) {
    const file = path.join(configDir, "account.json");
    if (account) await writePrivateJson(file, account);
    else await rm(file, { force: true });
}

/** For machines without a usable keychain. */
export function fileKeychain(configDir: string): Keychain {
    const file = path.join(configDir, "credentials.json");
    const read = async () => (await readJson<Record<string, string>>(file)) ?? {};
    return {
        get: async (origin) => (await read())[origin],
        set: async (origin, value) => writePrivateJson(file, { ...(await read()), [origin]: value }),
        delete: async (origin) => {
            const keys = await read();
            if (!(origin in keys)) return;
            delete keys[origin];
            await writePrivateJson(file, keys);
        },
    };
}

type KeyringEntry = { getPassword(): string | null; setPassword(value: string): void; deletePassword(): boolean };
export type KeyringModule = { Entry: new (service: string, account: string) => KeyringEntry };

function quietly<T>(use: () => T): T | undefined {
    try {
        return use();
    } catch {
        return undefined;
    }
}

/**
 * Falls back to the file when the module or the keychain is unavailable, such as in a container without a secret
 * service.
 */
export function systemKeychain(configDir: string, load: () => Promise<KeyringModule>): Keychain {
    const fallback = fileKeychain(configDir);
    const entry = async (origin: string) => {
        const keyring = await load().catch(() => undefined);
        return keyring && quietly(() => new keyring.Entry("fastploy", origin));
    };
    return {
        get: async (origin) => {
            const item = await entry(origin);
            return quietly(() => item?.getPassword()) ?? fallback.get(origin);
        },
        set: async (origin, value) => {
            const item = await entry(origin);
            const stored = quietly(() => {
                item?.setPassword(value);
                return !!item;
            });
            await (stored ? fallback.delete(origin) : fallback.set(origin, value));
        },
        delete: async (origin) => {
            const item = await entry(origin);
            quietly(() => item?.deletePassword());
            await fallback.delete(origin);
        },
    };
}
