import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { test } from "vitest";
import { projectRoot } from "./root-env.mjs";
import { generatedSecrets, setupDevelopmentEnvironment, setupEnvFile } from "./setup-dev-env.mjs";

function fakeVault(stored) {
    const calls = [];
    const vault = (args, input) => {
        calls.push({ args, input });
        if (args[0] !== "list") return "";
        assert.deepEqual(args, ["list", "development", "--state", "set", "--json"]);
        return JSON.stringify({ items: stored.map((name) => ({ name, state: "set" })) });
    };
    return { calls, vault, writes: () => calls.filter(({ args }) => args[0] === "set") };
}

const secretPattern = /^[A-Za-z0-9_-]{43}$/;

test("setup generates only missing secrets and never reads values", () => {
    const stored = generatedSecrets.filter((name) => name !== "FP_AGENT_GATEWAY_KEY");
    const { calls, vault, writes } = fakeVault([...stored, "CLOUDFLARE_TUNNEL_TOKEN"]);
    assert.deepEqual(setupDevelopmentEnvironment([], vault), ["FP_AGENT_GATEWAY_KEY"]);
    assert.deepEqual(
        calls.map(({ args }) => args[0]),
        ["list", "set"],
    );
    assert.deepEqual(writes()[0].args, ["set", "development", "FP_AGENT_GATEWAY_KEY", "--stdin"]);
    assert.match(writes()[0].input, secretPattern);
});

test("setup fills an empty vault with distinct secrets", () => {
    const { vault, writes } = fakeVault([]);
    assert.deepEqual(setupDevelopmentEnvironment([], vault), generatedSecrets);
    const values = writes().map(({ input }) => input);
    for (const value of values) assert.match(value, secretPattern);
    assert.equal(new Set(values).size, generatedSecrets.length);
});

test("setup leaves a complete vault untouched", () => {
    const { vault, writes } = fakeVault(generatedSecrets);
    assert.deepEqual(setupDevelopmentEnvironment([], vault), []);
    assert.equal(writes().length, 0);
});

test("reset and rotation replace only the named secrets", () => {
    const { vault, writes } = fakeVault(generatedSecrets);
    const rotate = ["FP_DEV_ACCOUNT_PASSWORD", "FP_PLATFORM_BOOTSTRAP_TOKEN"];
    assert.deepEqual(setupDevelopmentEnvironment(rotate, vault), rotate);
    assert.deepEqual(
        writes().map(({ args }) => args[2]),
        rotate,
    );
});

test("vault requirements and committed constants never share a name", () => {
    const read = (file) => parseEnv(readFileSync(path.join(projectRoot, file), "utf8"));
    const requirements = read(".env.example");
    const constants = Object.keys(read(".env.development"));
    assert.deepEqual(
        Object.entries(requirements).filter(([, value]) => value !== ""),
        [],
    );
    assert.deepEqual(
        generatedSecrets.filter((name) => !Object.hasOwn(requirements, name)),
        [],
    );
    assert.deepEqual(
        constants.filter((name) => Object.hasOwn(requirements, name)),
        [],
    );
});

function withEnvFile(text, check) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "fastploy-env-"));
    const file = path.join(directory, ".env");
    writeFileSync(file, text);
    try {
        return check(file);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

test("setup fills the empty and missing secrets of a .env and keeps its other lines", () => {
    withEnvFile("# a comment\nBETTER_AUTH_SECRET=kept\nFP_ENCRYPTION_KEY=\nFP_SMTP_URL=smtp://localhost\n", (file) => {
        const expected = generatedSecrets.filter((name) => name !== "BETTER_AUTH_SECRET");
        assert.deepEqual(setupEnvFile([], file), expected);
        const text = readFileSync(file, "utf8");
        const values = parseEnv(text);
        assert.equal(values.BETTER_AUTH_SECRET, "kept");
        assert.equal(values.FP_SMTP_URL, "smtp://localhost");
        for (const name of expected) assert.match(values[name], secretPattern);
        assert.ok(text.startsWith("# a comment\n"));
        assert.equal(text.match(/^FP_ENCRYPTION_KEY=/gm).length, 1);
        assert.equal(statSync(file).mode & 0o777, 0o600);
    });
});

test("setup rotates a named secret of a .env and leaves a complete one alone", () => {
    const complete = generatedSecrets.map((name) => `${name}=old-${name}`).join("\n");
    withEnvFile(complete, (file) => {
        assert.deepEqual(setupEnvFile([], file), []);
        assert.deepEqual(setupEnvFile(["FP_DEV_ACCOUNT_PASSWORD"], file), ["FP_DEV_ACCOUNT_PASSWORD"]);
        const values = parseEnv(readFileSync(file, "utf8"));
        assert.match(values.FP_DEV_ACCOUNT_PASSWORD, secretPattern);
        assert.equal(values.BETTER_AUTH_SECRET, "old-BETTER_AUTH_SECRET");
    });
});
