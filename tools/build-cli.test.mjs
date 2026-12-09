import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildCli, installScript } from "./build-cli.mjs";

describe("build-cli", () => {
    it("packs a runnable CLI with a checksummed manifest, and the public files the control plane serves", async () => {
        const out = mkdtempSync(path.join(tmpdir(), "fastploy-cli-build-"));
        const { version } = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"));
        const result = await buildCli({ out });

        const manifest = JSON.parse(readFileSync(path.join(out, "cli", "latest.json"), "utf8"));
        expect(manifest).toEqual({ version, sha256: result.sha256, file: `fastploy-${version}-${result.sha256}.tgz` });
        // Only the Release workflow has the signing key; fastploy update refuses this unsigned build.
        expect(result.files).not.toContain("latest.json.sig");
        const tarball = path.join(out, "cli", manifest.file);
        expect(createHash("sha256").update(readFileSync(tarball)).digest("hex")).toBe(manifest.sha256);

        const extracted = mkdtempSync(path.join(tmpdir(), "fastploy-cli-package-"));
        execFileSync("tar", ["-xzf", tarball, "-C", extracted]);
        const pkg = JSON.parse(readFileSync(path.join(extracted, "package", "package.json"), "utf8"));
        expect(pkg).toMatchObject({
            name: "fastploy",
            version,
            bin: { fastploy: "fastploy.mjs" },
            license: "AGPL-3.0-only",
        });
        expect(readFileSync(path.join(extracted, "package", "LICENSE"), "utf8")).toContain(
            "GNU AFFERO GENERAL PUBLIC LICENSE",
        );
        const cli = (...args) =>
            execFileSync(process.execPath, [path.join(extracted, "package", "fastploy.mjs"), ...args], {
                encoding: "utf8",
            }).trim();
        expect(cli("--version")).toBe(version);
        expect(cli("skill", "show")).toContain("name: fastploy");

        expect(JSON.parse(readFileSync(path.join(out, "schema", "v1.json"), "utf8"))).toMatchObject({
            $id: "https://app.fastploy.com/schema/v1.json",
            title: "fastploy.yaml",
        });
        const skill = readFileSync(path.join(out, "skill.md"), "utf8");
        expect(skill).toMatch(/^---\nname: fastploy\n/);
        // On the web, the skill's reference files are the docs pages.
        expect(skill).not.toContain("references/");
        expect(skill).toContain("[fastploy.yaml keys](https://app.fastploy.com/docs/fastploy-yaml-reference.md)");
        const llms = readFileSync(path.join(out, "llms.txt"), "utf8");
        expect(llms).toContain("[Variables and secrets](https://app.fastploy.com/docs/secrets.md) has the details.");
        expect(llms).toMatch(/^# Fastploy\n/);
        expect(llms).toContain("### Service keys");
        expect(llms).toContain("- [Quickstart](https://app.fastploy.com/docs/quickstart.md): ");
        expect(readFileSync(path.join(out, "cli", "install.sh"), "utf8")).toBe(installScript);
    }, 60_000);

    it("installs only a tarball whose checksum matches the manifest", () => {
        expect(installScript).toContain(`ORIGIN="\${FASTPLOY_URL:-https://app.fastploy.com}"`);
        expect(installScript).toContain("the download does not match its checksum");
        // Into the CLI's own directory, whatever Node version runs it, then tidies what earlier installs left.
        expect(installScript).toContain('npm install --global --prefix "$HOME_DIR" --ignore-scripts');
        expect(installScript).toContain('"$FASTPLOY" update >&2');
        execFileSync("sh", ["-n"], { input: installScript });
    });
});
