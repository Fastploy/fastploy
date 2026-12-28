import { authClient } from "@/web/lib/auth-client";

export async function signInWithAuthenticatorCode(code: string) {
    const { error } = await authClient.twoFactor.verifyTotp({ code, trustDevice: false });
    if (error) throw new Error(error.message ?? "That code didn't work. Try the next one.");
}

/** Better Auth forgets a backup code as it accepts it, so it answers a used one like a wrong one. */
export async function signInWithBackupCode(code: string) {
    const { error } = await authClient.twoFactor.verifyBackupCode({ code, trustDevice: false });
    if (!error) return;
    if (error.code === "INVALID_BACKUP_CODE")
        throw new Error("That backup code is wrong or already used. Try another one.");
    throw new Error(error.message ?? "That code didn't work. Try another one.");
}
