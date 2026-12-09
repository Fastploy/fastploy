import { createHmac, hkdfSync } from "node:crypto";
import { CryptoUtils } from "../utils/crypto.utils";
import type { EnvVariables } from "../utils/env-var.utils";

const DIGEST_KEY_INFO = "fastploy/zeeli-vault/values-digest/v1";

/**
 * HMAC-SHA256 over the JSON array of `[name, value]` pairs sorted by name, keyed by HKDF-SHA256 from Fastploy's
 * encryption key. Without the key a hash reveals nothing, so it can be stored to tell whether values changed.
 */
export function zeeliVaultValuesDigest(values: EnvVariables): string {
    const key = hkdfSync("sha256", CryptoUtils.getKey(), Buffer.alloc(0), DIGEST_KEY_INFO, 32);
    const pairs = Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1));
    return createHmac("sha256", Buffer.from(key)).update(JSON.stringify(pairs)).digest("base64url");
}

export function zeeliVaultValueMap(values: { name: string; value: string }[], names?: string[]): EnvVariables {
    const wanted = names && new Set(names);
    return Object.fromEntries(
        values.filter(({ name }) => !wanted || wanted.has(name)).map(({ name, value }) => [name, value]),
    );
}

/** Undefined asks for all of them. */
export function zeeliVaultRequestedNames(app: { vaultSelection: string; vaultKeys: string[] }) {
    return app.vaultSelection === "SELECTED" ? app.vaultKeys : undefined;
}
