import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { COMPUTE_REGISTRY } from "@/shared/utils/registry-host.utils";
import {
    adminAuthorization,
    buildCredentials,
    buildDockerConfig,
    pullCredential,
    registryPassword,
} from "./registry-credentials.utils";

/** The vectors the Agent's auth proxy is held to as well (agent/internal/registry/access_test.go). */
const vectors = JSON.parse(
    readFileSync(path.join(process.cwd(), "agent/protocol/v1/testdata/vectors/registry-credentials.json"), "utf8"),
) as { key: string; credentials: { username: string; password: string }[] };
const KEY = vectors.key;
const BUILD = {
    appId: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
    buildName: "b0123456789ab",
    attempt: 2,
    fingerprint: "a1".repeat(32),
};

describe("registry credentials", () => {
    it.each(vectors.credentials)("signs $username as the Agent's auth proxy checks it", ({ username, password }) => {
        expect(registryPassword(KEY, username)).toBe(password);
    });

    it("signs each username with the Compute's key, base64url without padding", () => {
        const expected = createHmac("sha256", KEY).update("pull").digest("base64url");
        expect(registryPassword(KEY, "pull")).toBe(expected);
        expect(expected).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(registryPassword("another key", "pull")).not.toBe(expected);
    });

    it("signs the control plane in as admin", () => {
        expect(adminAuthorization(KEY)).toBe(
            `Basic ${Buffer.from(`admin:${registryPassword(KEY, "admin")}`).toString("base64")}`,
        );
    });

    it("pulls as pull, from the name every Server maps to the registry", () => {
        expect(pullCredential(KEY)).toEqual({
            host: COMPUTE_REGISTRY,
            username: "pull",
            password: registryPassword(KEY, "pull"),
        });
        expect(COMPUTE_REGISTRY).toBe("registry.fastploy.internal");
    });

    it("names a build's App, its own name, attempt and fingerprint, and the expiry in its username, which the password signs", () => {
        const username = `build/${BUILD.appId}/b0123456789ab/2/${BUILD.fingerprint}/1800000000`;

        expect(buildCredentials(KEY, BUILD, new Date(1_800_000_000_999))).toEqual({
            username,
            password: registryPassword(KEY, username),
        });
    });

    it.each(["App", "a/b", "", "-web", "web:1"])(
        "refuses a build credential for %j, which is no repository",
        (appId) => {
            expect(() => buildCredentials(KEY, { ...BUILD, appId }, new Date())).toThrow(
                "is not a registry repository name",
            );
        },
    );

    it.each(["buildcache", "latest", "b0123", "b0123456789ab/x"])("refuses a build named %j", (buildName) => {
        expect(() => buildCredentials(KEY, { ...BUILD, buildName }, new Date())).toThrow("is not a build's name");
    });

    it.each(["", "fp-1", `${"a".repeat(64)}/1`])("refuses a build with the fingerprint %j", (fingerprint) => {
        expect(() => buildCredentials(KEY, { ...BUILD, fingerprint }, new Date())).toThrow(
            "is not a build's fingerprint",
        );
    });

    it("writes a Docker configuration for the Compute's registry only", () => {
        expect(
            JSON.parse(buildDockerConfig("registry.fastploy.test", { username: "build/web/1", password: "p" })),
        ).toEqual({
            auths: {
                "registry.fastploy.test": {
                    auth: Buffer.from("build/web/1:p").toString("base64"),
                },
            },
        });
    });
});
