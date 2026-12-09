// Fastploy's release signature check, shared by this action's install-cli.mjs and the fastploy CLI, which bundles
// it. The public keys live here, in the commit you pin, and never come from a server.
import { createPublicKey, verify } from "node:crypto";

/**
 * Ed25519 public keys, in standard base64, whose signature on a release Fastploy trusts. Only Fastploy's Release
 * workflow holds the private key; its control plane never does. They must equal releasePublicKeys in the Agent's
 * agent/internal/nodeagent/release_signature.go, which tools/release-signing.test.mjs checks.
 */
export const RELEASE_PUBLIC_KEYS = ["bUPl3sHdoOQ+N1E5U05o+x0Gv3RbriNUUFtWvpIks9M="];

/**
 * Whether one of `keys` signed `bytes` with `signature`, in base64.
 * @param {Buffer} bytes
 * @param {string} signature
 * @param {string[]} [keys]
 */
export function signedByFastploy(bytes, signature, keys = RELEASE_PUBLIC_KEYS) {
    const decoded = Buffer.from(signature.trim(), "base64");
    return keys.some((key) =>
        verify(
            null,
            bytes,
            createPublicKey({
                key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key, "base64").toString("base64url") },
                format: "jwk",
            }),
            decoded,
        ),
    );
}
