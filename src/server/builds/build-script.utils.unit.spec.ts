import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppBuildMethod } from "@/shared/model/app-source-info.model";
import { type BuildScriptApp, buildScript } from "./build-script.utils";

const context = (
    app: Partial<BuildScriptApp> = {},
    method: AppBuildMethod = "DOCKERFILE",
    variableNames: string[] = [],
) => ({
    app: { id: "app-1", ...app },
    method,
    buildName: "b0123456789ab",
    registryHost: "10.192.0.1:5000",
    fingerprint: "fingerprint-1",
    variableNames,
});

/**
 * Runs a build's script against a temporary workspace, with a stand-in BuildKit that prints what it was given: the
 * lines the script printed, then BuildKit's arguments, one per entry.
 */
function run(script: string, { dockerfileAt }: { dockerfileAt?: string } = {}) {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "fp-build-script-"));
    const bin = path.join(workspace, "bin");
    fs.mkdirSync(path.join(workspace, "source", "apps", "web"), { recursive: true });
    fs.mkdirSync(bin);
    if (dockerfileAt) fs.writeFileSync(path.join(workspace, "source", dockerfileAt, "Dockerfile"), "FROM scratch");
    fs.writeFileSync(
        path.join(bin, "buildctl-daemonless.sh"),
        "#!/bin/sh\nprintf 'BUILDCTL\\0'\nprintf '%s\\0' \"$@\"\n",
        {
            mode: 0o755,
        },
    );
    try {
        const output = execFileSync("sh", ["-c", script.replaceAll("/workspace", workspace)], {
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
            encoding: "utf8",
        }).replaceAll(workspace, "/workspace");
        const [printed = "", ...args] = output.split("BUILDCTL\0");
        return { printed, args: args.join("").split("\0").slice(0, -1) };
    } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
    }
}

/**
 * Runs the Railpack prepare step's handling of the variables against files like the build's own, and returns the
 * arguments Railpack would receive and the static site setting BuildKit would read.
 */
function prepareArguments(script: string, variables: Record<string, string>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fp-railpack-prepare-"));
    const variablesDir = path.join(root, "build-variables");
    fs.mkdirSync(variablesDir);
    fs.mkdirSync(path.join(root, "workspace", "plan", "secrets"), { recursive: true });
    for (const [name, value] of Object.entries(variables)) fs.writeFileSync(path.join(variablesDir, name), value);
    const lines = script.split("\n");
    const handling = lines.slice(lines.indexOf("set --"), lines.indexOf('FP_PNPM_OVERRIDE=""'));
    try {
        const output = execFileSync(
            "bash",
            [
                "-c",
                [...handling, `printf '%s\\0' "$@"`]
                    .join("\n")
                    .replaceAll("/build-variables", variablesDir)
                    .replaceAll("/workspace", path.join(root, "workspace")),
            ],
            { env: { ...process.env, FP_BUILD_VARIABLES: Object.keys(variables).join(" ") }, encoding: "utf8" },
        );
        return {
            args: output.split("\0").slice(0, -1),
            spaOutputDir: fs.readFileSync(
                path.join(root, "workspace", "plan", "secrets", "RAILPACK_SPA_OUTPUT_DIR"),
                "utf8",
            ),
        };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

describe("buildScript", () => {
    it("starts rootless BuildKit without its process sandbox, and waits for it on a busy Server", () => {
        const script = buildScript(context());

        expect(script.split("\n").slice(0, 3)).toEqual([
            "set -eu",
            "export BUILDKITD_FLAGS='--config /home/user/.config/buildkit/buildkitd.toml --oci-worker-no-process-sandbox'",
            "export BUILDCTL_CONNECT_RETRIES_MAX=104",
        ]);
    });

    it("builds a Dockerfile apart from its context, with its target and literal build arguments, and pushes the image", () => {
        const argument = "spaces; $(touch /tmp/injected) \nsecond line";
        const { args } = run(
            buildScript(
                context({
                    dockerfilePath: "apps/web/Dockerfile",
                    dockerBuildContext: ".",
                    dockerBuildTarget: "production",
                    dockerBuildArgs: JSON.stringify({ TOKEN: argument }),
                }),
            ),
        );

        expect(args).toEqual(
            expect.arrayContaining([
                "dockerfile.v0",
                "context=/workspace/source",
                "dockerfile=/workspace/source/apps/web",
                "filename=Dockerfile",
                "target=production",
                `build-arg:TOKEN=${argument}`,
                "type=image,name=10.192.0.1:5000/app-1:b0123456789ab,push=true",
                "/workspace/metadata.json",
            ]),
        );
    });

    it.each(["../outside", "/outside"])("refuses a build context outside the repository: %s", (dockerBuildContext) => {
        expect(() => buildScript(context({ dockerBuildContext }))).toThrow("within the repository");
    });

    it("refuses malformed build arguments without repeating them", () => {
        expect(() => buildScript(context({ dockerBuildArgs: '{"invalid key":"secret"}' }))).toThrow(
            /^Docker build arguments must be a JSON object of valid argument names and string values\.$/,
        );
    });

    it("hands every variable to BuildKit as a secret named like it, and keeps each fingerprint's layer cache apart", () => {
        const { args } = run(
            buildScript(
                context({ dockerBuildArgs: JSON.stringify({ NODE_VERSION: "22" }) }, "DOCKERFILE", [
                    "NEXT_PUBLIC_API_URL",
                    "NPM_TOKEN",
                ]),
            ),
        );

        expect(args.join(" ")).toContain(
            "--secret id=NEXT_PUBLIC_API_URL,src=/build-variables/NEXT_PUBLIC_API_URL --secret id=NPM_TOKEN,src=/build-variables/NPM_TOKEN",
        );
        expect(args.filter((arg) => arg.startsWith("build-arg:"))).toEqual(["build-arg:NODE_VERSION=22"]);
        // BuildKit reuses a cached step whatever its secrets hold.
        expect(args).toEqual(
            expect.arrayContaining([
                "type=registry,ref=10.192.0.1:5000/app-1:buildcache-fingerprint-1",
                "type=registry,ref=10.192.0.1:5000/app-1:buildcache-fingerprint-1,mode=max,ignore-error=true",
            ]),
        );
    });

    it("uses the App's one layer cache for a Dockerfile build that reads no variables", () => {
        const { args } = run(buildScript(context()));

        expect(args).toContain("type=registry,ref=10.192.0.1:5000/app-1:buildcache,mode=max,ignore-error=true");
        expect(args).not.toContain("--secret");
    });

    it("builds the root directory's Dockerfile automatically when the commit has one, and skips Railpack", () => {
        const script = buildScript(context({ rootDirectory: "apps/web" }, "AUTOMATIC", ["API_URL"]));

        const { printed, args } = run(script, { dockerfileAt: "apps/web" });

        expect(printed).toBe("Found apps/web/Dockerfile. Building it with Docker (BuildKit).\n");
        expect(args).toEqual(
            expect.arrayContaining([
                "dockerfile.v0",
                "context=/workspace/source/apps/web",
                "id=API_URL,src=/build-variables/API_URL",
            ]),
        );
        expect(args).not.toContain("gateway.v0");
    });

    it("builds with Railpack automatically when the commit has no Dockerfile", () => {
        const script = buildScript(context({ rootDirectory: "apps/web" }, "AUTOMATIC"));
        const lines = script.split("\n");

        const noDockerfile = lines.indexOf("echo 'No Dockerfile found. Building automatically.'");
        expect(noDockerfile).toBeGreaterThan(lines.indexOf("fi"));
        expect(lines.slice(noDockerfile).join("\n")).toContain("railpack prepare");
        expect(lines.at(-1)).toContain("'--frontend' 'gateway.v0'");
        execFileSync("sh", ["-n"], { input: script });
    });

    it("pins Railpack, builds lockfile v9 pnpm projects with pnpm 10, and serves a static site before giving up", () => {
        const script = buildScript(context({}, "RAILPACK"));

        expect(script).toMatch(/RAILPACK_SHA256="[0-9a-f]{64}"/);
        expect(script).toContain("sha256sum -c -");
        expect(script).toContain('{"packages":{"pnpm":"10"}}');
        expect(script).toContain("FP_HAS_START_COMMAND='false'");
        expect(buildScript(context({ containerCommand: "node server.js" }, "RAILPACK"))).toContain(
            "FP_HAS_START_COMMAND='true'",
        );
        expect(script.indexOf("Serving the static build output")).toBeLessThan(
            script.indexOf("Nothing starts this App."),
        );
        execFileSync("sh", ["-n"], { input: script });
    });

    it("hands each variable to Railpack and BuildKit as a secret, and the static site setting from the plan", () => {
        const script = buildScript(context({}, "RAILPACK", ["DATABASE_URL", "RAILPACK_SPA_OUTPUT_DIR"]));
        const buildctl = script.split("\n").at(-1) ?? "";

        expect(buildctl).toContain("'id=DATABASE_URL,src=/build-variables/DATABASE_URL'");
        expect(buildctl).toContain("'build-arg:secrets-hash=fingerprint-1'");
        expect(buildctl.match(/id=RAILPACK_SPA_OUTPUT_DIR,src=[^']+/g)).toEqual([
            "id=RAILPACK_SPA_OUTPUT_DIR,src=/workspace/plan/secrets/RAILPACK_SPA_OUTPUT_DIR",
        ]);
    });

    it("passes each value to Railpack literally, reading it from its file", () => {
        const variables = {
            RAILPACK_SPA_OUTPUT_DIR: "public-site",
            RAILPACK_BUILD_CMD: "echo $(whoami) $$HOME",
            DATABASE_URL: "postgres://user:keep-me@db/app",
            MULTILINE: "first line\nsecond 'quoted' line",
            EMPTY: "",
        };
        const script = buildScript(context({}, "RAILPACK", Object.keys(variables)));

        expect(prepareArguments(script, variables)).toEqual({
            args: [
                "--env",
                "RAILPACK_SPA_OUTPUT_DIR=public-site",
                "--env",
                "RAILPACK_BUILD_CMD=echo $(whoami) $$HOME",
                "--env",
                "DATABASE_URL=postgres://user:keep-me@db/app",
                "--env",
                "MULTILINE=first line\nsecond 'quoted' line",
            ],
            spaOutputDir: "public-site",
        });
        expect(prepareArguments(script, { TOKEN: "x" })).toEqual({ args: ["--env", "TOKEN=x"], spaOutputDir: "" });
        for (const value of Object.values(variables).filter(Boolean)) expect(script).not.toContain(value);
    });

    it("quotes the root directory as one word", () => {
        const script = buildScript(context({ rootDirectory: "apps/web$(touch x)" }, "RAILPACK"));

        expect(script).toContain("RAILPACK_SOURCE_PATH='/workspace/source/apps/web$(touch x)'");
    });
});
