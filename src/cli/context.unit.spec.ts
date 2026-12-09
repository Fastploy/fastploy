import { statSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { memoryKeychain, ORIGIN } from "./cli-test.fixture";
import {
    defaultConfigDir,
    fileKeychain,
    type KeyringModule,
    normalizeOrigin,
    readAccount,
    systemKeychain,
    token,
    writeAccount,
} from "./context";

const temp = () => mkdtemp(path.join(tmpdir(), "fastploy-config-"));

describe("CLI context", () => {
    it("accepts HTTPS origins, and HTTP only on this machine", () => {
        expect(normalizeOrigin("https://app.fastploy.com/some/path")).toBe("https://app.fastploy.com");
        expect(normalizeOrigin("http://localhost:3000")).toBe("http://localhost:3000");
        expect(() => normalizeOrigin("http://fastploy.example")).toThrow("http://fastploy.example must use HTTPS.");
        expect(() => normalizeOrigin("fastploy")).toThrow("fastploy is not a URL.");
    });

    it("keeps its files under XDG_CONFIG_HOME or ~/.config", () => {
        expect(defaultConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "/home/me")).toBe("/xdg/fastploy");
        expect(defaultConfigDir({}, "/home/me")).toBe("/home/me/.config/fastploy");
    });

    it("prefers FASTPLOY_TOKEN, then the stored key, and says how to log in", async () => {
        const keychain = memoryKeychain({ [ORIGIN]: "stored" });
        expect(await token({ env: { FASTPLOY_TOKEN: " env " }, keychain, origin: ORIGIN })).toBe("env");
        expect(await token({ env: {}, keychain, origin: ORIGIN })).toBe("stored");
        await expect(token({ env: {}, keychain, origin: "https://other.test" })).rejects.toMatchObject({
            message: "Not logged in to https://other.test. Run fastploy login.",
            exitCode: 3,
        });
    });

    it("stores keys and the account in files only the user can read", async () => {
        const dir = await temp();
        const keychain = fileKeychain(dir);
        await keychain.delete(ORIGIN);
        await keychain.set(ORIGIN, "one");
        await keychain.set("https://other.test", "two");
        await keychain.delete(ORIGIN);
        expect(await keychain.get(ORIGIN)).toBeUndefined();
        expect(await keychain.get("https://other.test")).toBe("two");
        expect(statSync(path.join(dir, "credentials.json")).mode & 0o777).toBe(0o600);

        await writeAccount(dir, { origin: ORIGIN, email: "a@example.com", organization: "Acme" });
        expect(await readAccount(dir)).toEqual({ origin: ORIGIN, email: "a@example.com", organization: "Acme" });
        await writeAccount(dir, undefined);
        expect(await readAccount(dir)).toBeUndefined();
    });

    it("uses the OS keychain when it works and the file when it does not", async () => {
        const dir = await temp();
        const stored = new Map<string, string>();
        const keyring: KeyringModule = {
            Entry: class {
                constructor(
                    readonly service: string,
                    readonly account: string,
                ) {}
                getPassword() {
                    return stored.get(this.account) ?? null;
                }
                setPassword(value: string) {
                    stored.set(this.account, value);
                }
                deletePassword() {
                    return stored.delete(this.account);
                }
            },
        };
        const system = systemKeychain(dir, async () => keyring);
        await system.set(ORIGIN, "secret");
        expect(stored.get(ORIGIN)).toBe("secret");
        expect(await system.get(ORIGIN)).toBe("secret");
        await system.delete(ORIGIN);
        expect(stored.has(ORIGIN)).toBe(false);

        const missing = systemKeychain(dir, () => Promise.reject(new Error("no module")));
        await missing.set(ORIGIN, "fallback");
        expect(JSON.parse(await readFile(path.join(dir, "credentials.json"), "utf8"))).toEqual({
            [ORIGIN]: "fallback",
        });
        expect(await missing.get(ORIGIN)).toBe("fallback");
        await missing.delete(ORIGIN);
        expect(await missing.get(ORIGIN)).toBeUndefined();
    });
});
