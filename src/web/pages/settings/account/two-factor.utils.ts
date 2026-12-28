import { authClient } from "@/web/lib/auth-client";

/** Refused when the password is wrong; the authenticator and its backup codes stop working once it succeeds. */
export async function turnOffTwoFactor(password: string) {
    const { error } = await authClient.twoFactor.disable({ password });
    if (error) throw new Error(error.message ?? "Couldn't turn it off. Check your password and try again.");
}

/**
 * Two-factor turns on once a code from the authenticator is verified. Better Auth refuses to start while it is on, so
 * replacing an authenticator turns it off first.
 */
export async function enrollAuthenticator(password: string) {
    const { data, error } = await authClient.twoFactor.enable({ password, issuer: "Fastploy", method: "totp" });
    if (error) throw new Error(error.message ?? "Couldn't start setup. Try again.");
    if (data.method !== "totp") throw new Error("Couldn't start setup. Try again.");
    return data;
}
