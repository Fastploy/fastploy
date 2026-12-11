import { createHmac } from "node:crypto";
import { COMPUTE_REGISTRY } from "@/shared/utils/registry-host.utils";

/**
 * Each credential is a username and the HMAC-SHA256 of it under the Compute's registry key, base64url without padding,
 * so the registry's auth proxy checks any of them with the key alone.
 * `agent/protocol/v1/testdata/vectors/registry-credentials.json` holds both sides to them.
 * - `admin`: the control plane, through the registry Server's Agent only.
 * - `pull`: every Server's containerd, from the sealed bundle of each Deployment that runs a build.
 * - `build/<appId>/<build>/<attempt>/<fingerprint>/<expiry>`: one attempt of one build, which makes the tag `<build>` in
 *   its App's repository once and writes the App's layer caches, until the expiry, in Unix seconds. The proxy ends it
 *   with its attempt, and a build that runs again needs one that still works.
 */

const PULL_USERNAME = "pull";
const ADMIN_USERNAME = "admin";
/** A repository name the registry accepts, and the form of every App ID. */
const REPOSITORY = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const BUILD_NAME = /^b[0-9a-f]{12}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;

export function registryPassword(key: string, username: string) {
    return createHmac("sha256", key).update(username).digest("base64url");
}

/** The gateway keeps `Authorization` for itself. */
export function adminAuthorization(key: string) {
    return basic(ADMIN_USERNAME, registryPassword(key, ADMIN_USERNAME));
}

export function pullCredential(key: string) {
    return { host: COMPUTE_REGISTRY, username: PULL_USERNAME, password: registryPassword(key, PULL_USERNAME) };
}

/** A credential that pushes only the build's own image and its App's layer caches, until `expiresAt`. */
export function buildCredentials(
    key: string,
    {
        appId,
        buildName,
        attempt,
        fingerprint,
    }: { appId: string; buildName: string; attempt: number; fingerprint: string },
    expiresAt: Date,
) {
    if (!REPOSITORY.test(appId)) throw new Error(`${appId} is not a registry repository name.`);
    if (!BUILD_NAME.test(buildName)) throw new Error(`${buildName} is not a build's name.`);
    if (!FINGERPRINT.test(fingerprint)) throw new Error(`${fingerprint} is not a build's fingerprint.`);
    const username = `build/${appId}/${buildName}/${attempt}/${fingerprint}/${Math.floor(expiresAt.getTime() / 1000)}`;
    return { username, password: registryPassword(key, username) };
}

export function registryImage(registryHost: string, appId: string, tag: string) {
    return `${registryHost}/${appId}:${tag}`;
}

export function buildDockerConfig(registryHost: string, credentials: { username: string; password: string }) {
    return JSON.stringify({ auths: { [registryHost]: { auth: basicToken(credentials) } } });
}

/** What an `Authorization: Basic` header and a Docker configuration hold. */
export function basicToken({ username, password }: { username: string; password: string }) {
    return Buffer.from(`${username}:${password}`).toString("base64");
}

function basic(username: string, password: string) {
    return `Basic ${basicToken({ username, password })}`;
}
