import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    AGENT_VERSION_FILE,
    agentBuilderStage,
    agentInputsSha256,
    formatAgentVersionFile,
    nextAgentVersion,
    parseAgentVersionFile,
    readRecordedAgentVersion,
} from "./agent-version.mjs";

const IMAGE = "golang:1.27.2-alpine@sha256:abc";
const stage = (image, flags = "-trimpath") =>
    `FROM ${image} AS agent-builder\nRUN CGO_ENABLED=0 go build ${flags} ./...\n`;
const dockerfile = (image, flags) =>
    `FROM node:26-alpine AS base\nRUN echo base\n\n${stage(image, flags)}\nFROM base AS runner\nRUN echo runner\n`;
const STAGE = stage(IMAGE);
const file = (name, content) => ({ file: name, bytes: Buffer.from(content) });
const sources = [file("agent/go.mod", "module agent\n"), file("agent/cmd/fastploy-agent/main.go", "package main\n")];

describe("Agent inputs hash", () => {
    it("changes with the Agent sources and the Go builder image, and not with their order", () => {
        const hash = agentInputsSha256(sources, STAGE);
        expect(hash).toMatch(/^[a-f0-9]{64}$/);
        expect(agentInputsSha256([...sources].reverse(), STAGE)).toBe(hash);
        expect(
            agentInputsSha256([sources[0], file("agent/cmd/fastploy-agent/main.go", "package x\n")], STAGE),
        ).not.toBe(hash);
        expect(agentInputsSha256([...sources, file("agent/internal/new.go", "package internal\n")], STAGE)).not.toBe(
            hash,
        );
        expect(agentInputsSha256(sources, stage("golang:1.27.3-alpine@sha256:def"))).not.toBe(hash);
        // The build flags shape the binaries as much as the toolchain does.
        expect(agentInputsSha256(sources, stage(IMAGE, "-trimpath -tags netgo"))).not.toBe(hash);
    });

    it("changes with the Server bundle's source, which ships under the Agent's version", () => {
        const hash = agentInputsSha256(sources, STAGE);
        const bundle = file("setup/server-bundle/bundle.base.json", '{"runtime":{"runc":{"version":"v1.6.0"}}}');
        const withBundle = agentInputsSha256([...sources, bundle], STAGE);
        expect(withBundle).not.toBe(hash);
        const oneByte = file("setup/server-bundle/bundle.base.json", '{"runtime":{"runc":{"version":"v1.6.1"}}}');
        expect(agentInputsSha256([...sources, oneByte], STAGE)).not.toBe(withBundle);
        // The rest of setup/ is not the Agent's, which its version does not cover.
        const others = [file("setup/README.md", "")];
        expect(agentInputsSha256([...sources, bundle, ...others], STAGE)).toBe(withBundle);
    });

    it("changes with fastploy-proxy's sources, which the bundle pins under the Agent's version, not its tests", () => {
        const hash = agentInputsSha256(sources, STAGE);
        const proxy = file("proxy/internal/server/router.go", "package server\n");
        const withProxy = agentInputsSha256([...sources, proxy], STAGE);
        expect(withProxy).not.toBe(hash);
        const tests = [
            file("proxy/internal/server/router_test.go", "package server\n"),
            file("proxy/internal/config/testdata/document.json", "{}"),
        ];
        expect(agentInputsSha256([...sources, proxy, ...tests], STAGE)).toBe(withProxy);
    });

    it("ignores tests, fixtures, the gateway in the control plane, and the version record itself", () => {
        const hash = agentInputsSha256(sources, STAGE);
        const ignored = [
            file("agent/internal/update/update_test.go", "package update\n"),
            file("agent/internal/update/testdata/release.json", "{}"),
            file("agent/internal/gateway/server.go", "package gateway\n"),
            file("agent/cmd/fastploy-agent-gateway/main.go", "package main\n"),
            file(AGENT_VERSION_FILE, "{}"),
            file("backup-runner/main.go", "package main\n"),
        ];
        expect(agentInputsSha256([...sources, ...ignored], STAGE)).toBe(hash);
    });

    it("reads the whole agent-builder stage, not the stages around it, and refuses a Dockerfile without one", () => {
        expect(agentBuilderStage(dockerfile(IMAGE))).toBe(STAGE);
        expect(agentBuilderStage(`${dockerfile(IMAGE)}RUN echo more\n`)).toBe(STAGE);
        expect(agentBuilderStage(`FROM --platform=$BUILDPLATFORM golang:1 AS agent-builder\nRUN go build\n`)).toBe(
            "FROM --platform=$BUILDPLATFORM golang:1 AS agent-builder\nRUN go build\n",
        );
        expect(() => agentInputsSha256(sources, agentBuilderStage("FROM node:26 AS base\n"))).toThrow(
            "no agent-builder stage",
        );
    });
});

describe("next Agent version", () => {
    const recorded = { version: "0.7.0", inputsSha256: "a".repeat(64) };

    it("keeps the Agent version when its inputs did not change, so Servers are not asked to update", () => {
        expect(nextAgentVersion(recorded, "a".repeat(64), "0.43.0")).toBe(recorded);
    });

    it("gives changed Agents the platform version of the release", () => {
        expect(nextAgentVersion(recorded, "b".repeat(64), "0.43.0")).toEqual({
            version: "0.43.0",
            inputsSha256: "b".repeat(64),
        });
    });

    it("never lowers the Agent version and refuses a malformed platform version", () => {
        expect(() => nextAgentVersion({ ...recorded, version: "0.44.0" }, "b".repeat(64), "0.43.0")).toThrow(
            "Release version must increase",
        );
        expect(() => nextAgentVersion(recorded, "b".repeat(64), "v0.43.0")).toThrow("stable semantic version");
    });

    it("round-trips the version file and rejects a malformed one", () => {
        const text = formatAgentVersionFile(recorded);
        expect(text).toContain("Do not edit by hand");
        expect(parseAgentVersionFile(text)).toEqual(recorded);
        expect(() => parseAgentVersionFile('{"version":"1.0","inputsSha256":"a"}')).toThrow("stable semantic version");
        expect(() => parseAgentVersionFile('{"version":"1.0.0"}')).toThrow("needs an inputsSha256");
    });

    it("records a valid Agent version in this repository", () => {
        expect(readRecordedAgentVersion(path.resolve(import.meta.dirname, "..")).version).toMatch(/^\d+\.\d+\.\d+$/);
    });
});

const directories = [];
afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

/** A repository with the tool, a Dockerfile, an Agent source, and the version the last release recorded. */
async function repository() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-agent-version-test-"));
    directories.push(root);
    await fs.mkdir(path.join(root, "tools"));
    for (const name of ["agent-version.mjs", "release-manifest.mjs"]) {
        await fs.copyFile(new URL(name, import.meta.url), path.join(root, "tools", name));
    }
    await fs.mkdir(path.join(root, "agent"));
    await fs.writeFile(path.join(root, "Dockerfile"), dockerfile(IMAGE));
    await fs.writeFile(path.join(root, "agent/main.go"), "package main\n");
    const hash = agentInputsSha256([file("agent/main.go", "package main\n")], STAGE);
    await fs.writeFile(
        path.join(root, AGENT_VERSION_FILE),
        formatAgentVersionFile({ version: "0.7.0", inputsSha256: hash }),
    );
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    return root;
}
const run = (root, ...args) =>
    execFileSync(process.execPath, [path.join(root, "tools/agent-version.mjs"), ...args], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });

describe("agent-version command", () => {
    it("keeps the record for an unchanged Agent and passes the release check", async () => {
        const root = await repository();
        expect(run(root, "check")).toContain("Agent 0.7.0 matches its recorded sources");
        expect(run(root, "next", "0.43.0")).toBe(await fs.readFile(path.join(root, AGENT_VERSION_FILE), "utf8"));
        expect(run(root, "version").trim()).toBe("0.7.0");
    });

    it("moves a changed Agent to the release's version and fails a release that kept the old record", async () => {
        const root = await repository();
        await fs.writeFile(path.join(root, "agent/main.go"), "package main\n\nfunc main() {}\n");
        expect(() => run(root, "check")).toThrow("differ from the hash in agent/version.json");
        const next = run(root, "next", "0.43.0");
        expect(parseAgentVersionFile(next).version).toBe("0.43.0");
        await fs.writeFile(path.join(root, AGENT_VERSION_FILE), next);
        expect(run(root, "check")).toContain("Agent 0.43.0 matches");
    });

    it("compares with the last release's record, even on a release commit after an older recorded change", async () => {
        const root = await repository();
        const lastRelease = path.join(root, "last-release.json");
        await fs.copyFile(path.join(root, AGENT_VERSION_FILE), lastRelease);
        await fs.writeFile(path.join(root, "agent/main.go"), "package main\n\nfunc main() {}\n");
        await fs.writeFile(path.join(root, AGENT_VERSION_FILE), run(root, "next", "0.43.0"));
        // Another Agent change lands before the next release.
        await fs.writeFile(path.join(root, "agent/main.go"), "package main\n\nfunc main() { println() }\n");
        expect(() => run(root, "next", "0.43.0")).toThrow("Release version must increase");
        const next = parseAgentVersionFile(run(root, "next", "0.43.0", "--recorded", lastRelease));
        expect(next.version).toBe("0.43.0");
        await fs.writeFile(path.join(root, AGENT_VERSION_FILE), formatAgentVersionFile(next));
        expect(run(root, "check")).toContain("Agent 0.43.0 matches");
    });

    it("rises when the Server bundle changes, and not for the rest of setup/", async () => {
        const root = await repository();
        await fs.mkdir(path.join(root, "setup/server-bundle"), { recursive: true });
        await fs.writeFile(path.join(root, "setup/README.md"), "");
        execFileSync("git", ["add", "."], { cwd: root });
        expect(run(root, "check")).toContain("matches");
        await fs.writeFile(path.join(root, "setup/server-bundle/bundle.base.json"), '{"schema":1}');
        execFileSync("git", ["add", "."], { cwd: root });
        expect(() => run(root, "check")).toThrow("differ from the hash");
        expect(parseAgentVersionFile(run(root, "next", "0.43.0")).version).toBe("0.43.0");
    });

    it("counts only tracked files, so a local build output does not change the Agent", async () => {
        const root = await repository();
        await fs.writeFile(path.join(root, "agent/untracked.go"), "package main\n");
        expect(run(root, "check")).toContain("matches");
        await fs.writeFile(path.join(root, "Dockerfile"), `${dockerfile(IMAGE)}RUN echo platform only\n`);
        expect(run(root, "check")).toContain("matches");
        await fs.writeFile(path.join(root, "Dockerfile"), dockerfile(IMAGE, "-trimpath -ldflags=-s"));
        expect(() => run(root, "check")).toThrow("differ from the hash");
    });

    it("explains its usage", async () => {
        const root = await repository();
        expect(() => run(root, "bump")).toThrow("Usage: node tools/agent-version.mjs");
    });
});
