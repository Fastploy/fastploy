import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
    assertConventionalTitle,
    assertReleaseVersion,
    assertVersionAdvance,
    createReleaseManifest,
    parseReleaseManifest,
    RELEASE_ARTIFACTS,
} from "./release-manifest.mjs";

const input = () => ({
    version: "0.1.1",
    sourceSha: "b".repeat(40),
    artifacts: Object.fromEntries(
        Object.entries(RELEASE_ARTIFACTS).map(([name, identity]) => [
            name,
            {
                ...identity,
                version: "0.1.1",
                sourceSha: "b".repeat(40),
                sha256: "c".repeat(64),
                size: 100,
            },
        ]),
    ),
    bundle: { version: "0.1.1", bytes: Buffer.from('{"schema":1,"version":"0.1.1"}\n') },
});
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

describe("release manifest", () => {
    it("records exact artifacts and the Server bundle's bytes", () => {
        const value = input();
        expect(createReleaseManifest(value)).toEqual({
            schemaVersion: 1,
            version: value.version,
            sourceSha: value.sourceSha,
            artifacts: value.artifacts,
            bundle: { version: "0.1.1", sha256: sha256(value.bundle.bytes) },
        });
    });
    it("pins the Server bundle by its exact bytes, so one changed byte is another release", () => {
        const changed = { ...input().bundle, bytes: Buffer.from('{"schema":1,"version":"0.1.2"}\n') };
        expect(createReleaseManifest({ ...input(), bundle: changed }).bundle.sha256).not.toBe(
            createReleaseManifest(input()).bundle.sha256,
        );
    });
    it("requires the Server bundle, with the Agent's version and a checksum", () => {
        const manifest = createReleaseManifest(input());
        expect(() => parseReleaseManifest({ ...manifest, bundle: undefined })).toThrow("Agent version");
        expect(() => parseReleaseManifest({ ...manifest, bundle: { version: "0.1.1", sha256: "x" } })).toThrow(
            "bundle checksum",
        );
        expect(() => parseReleaseManifest({ ...manifest, bundle: { ...manifest.bundle, version: "0.1.0" } })).toThrow(
            "the Agent's version",
        );
    });
    it.each(["0.1.1-rc.1", "v0.1.1", "01.1.1", "0.1"])("rejects unstable or malformed version %s", (version) => {
        expect(() => assertReleaseVersion(version)).toThrow("stable semantic version");
    });
    it("rejects abbreviated source identity", () => {
        expect(() => createReleaseManifest({ ...input(), sourceSha: "abc1234" })).toThrow("full Git commit");
    });
    it("requires the complete artifact set", () => {
        const value = input();
        delete value.artifacts["fastploy-agent-linux-arm64"];
        expect(() => createReleaseManifest(value)).toThrow("incomplete");
    });
});

describe("release titles", () => {
    it.each(["fix(logs): recover streams", "feat!: change API", "chore(main): release 0.1.1"])(
        "accepts %s",
        (title) => {
            expect(() => assertConventionalTitle(title)).not.toThrow();
        },
    );
    it.each(["update things", "fix: ", "fix: valid\nfeat: injected", "Fix: casing"])("rejects %s", (title) => {
        expect(() => assertConventionalTitle(title)).toThrow("Conventional Commit");
    });
});

describe("release manifest parser", () => {
    it("validates a published manifest without changing its identity", () => {
        const manifest = createReleaseManifest(input());
        expect(parseReleaseManifest(manifest)).toBe(manifest);
    });
    it.each([null, {}, { schemaVersion: 2 }])("rejects unsupported schema %j", (manifest) => {
        expect(() => parseReleaseManifest(manifest)).toThrow("schema");
    });
});

describe("release sequence", () => {
    it.each([
        ["0.1.0", "0.1.1"],
        ["0.1.9", "0.2.0"],
        ["0.9.9", "1.0.0"],
    ])("allows %s to %s", (previous, next) => {
        expect(() => assertVersionAdvance(previous, next)).not.toThrow();
    });
    it.each([
        ["0.1.0", "0.1.0"],
        ["1.0.0", "0.99.99"],
        ["1.1.0", "1.0.9"],
    ])("rejects %s to %s", (previous, next) => {
        expect(() => assertVersionAdvance(previous, next)).toThrow("must increase");
    });
});

describe("release binary inventory", () => {
    it("requires both Agent binaries", () => {
        const value = input();
        delete value.artifacts["fastploy-agent-linux-amd64"];
        expect(() => createReleaseManifest(value)).toThrow("artifact set");
    });
    it.each([
        ["component", "gateway", "identity"],
        ["architecture", "arm64", "identity"],
        ["sha256", "bad", "checksum"],
        ["size", 0, "size"],
        ["size", 1.5, "size"],
        ["sourceSha", "bad", "source SHA"],
        ["sourceSha", "f".repeat(40), "does not match"],
        ["version", "0.2.0-rc.1", "stable semantic version"],
    ])("rejects incorrect Agent %s", (field, replacement, message) => {
        const value = input();
        value.artifacts["fastploy-agent-linux-amd64"][field] = replacement;
        expect(() => createReleaseManifest(value)).toThrow(message);
    });
    it("records Agent versions independently of the platform version", () => {
        const value = input();
        for (const artifact of Object.values(value.artifacts)) artifact.version = "0.4.0";
        value.bundle.version = "0.4.0";
        expect(createReleaseManifest(value).artifacts["fastploy-agent-linux-arm64"].version).toBe("0.4.0");
    });
    it("rejects absent artifact metadata", () => {
        const value = input();
        value.artifacts["fastploy-agent-linux-amd64"] = null;
        expect(() => createReleaseManifest(value)).toThrow("metadata");
    });
});
