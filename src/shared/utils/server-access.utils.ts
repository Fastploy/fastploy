import type { ServerSignIn, SignInMethod } from "@/shared/model/server-security-report.model";

const METHOD_LABELS: Record<SignInMethod, string> = {
    SSH_KEY: "SSH key",
    SSH_PASSWORD: "password",
    SSH_OTHER: "SSH",
    TAILSCALE_SSH: "Tailscale SSH",
    CONSOLE: "the console",
    REMOTE: "a remote sign-in",
};

/** "root from 203.0.113.4 by SSH key", "root at the console", "root from 100.101.102.103 by Tailscale SSH as alice@example.com". */
export function describeSignIn(signIn: Pick<ServerSignIn, "account" | "source" | "method" | "identity">) {
    if (signIn.method === "CONSOLE") return `${signIn.account} at the console`;
    const from = signIn.source ? ` from ${signIn.source}` : "";
    const as = signIn.identity ? ` as ${signIn.identity}` : "";
    return `${signIn.account}${from} by ${METHOD_LABELS[signIn.method]}${as}`;
}

/** "SSH key as maya@laptop", "Password", "The console": how someone signed in, without who or from where. */
export function signInMethod(signIn: Pick<ServerSignIn, "method" | "identity">) {
    const label = METHOD_LABELS[signIn.method];
    const as = signIn.identity ? ` as ${signIn.identity}` : "";
    return `${label.charAt(0).toUpperCase()}${label.slice(1)}${as}`;
}

/** The same sign-in in every report gets the same key, whichever of the Server's records it came from. */
export function signInKey(nodeId: string, signIn: Pick<ServerSignIn, "at" | "account" | "source">) {
    return `sign-in:${nodeId}:${Math.floor(signIn.at.getTime() / 1000)}:${signIn.account}:${signIn.source}`;
}

/** "SHA256:+DiY3wvv…vCOqU": enough of a fingerprint to tell keys apart in a list. */
export function shortFingerprint(fingerprint: string) {
    const value = fingerprint.replace(/^SHA256:/, "");
    return value.length <= 16 ? fingerprint : `SHA256:${value.slice(0, 8)}…${value.slice(-5)}`;
}
