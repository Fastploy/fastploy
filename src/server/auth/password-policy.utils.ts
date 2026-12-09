import { isPasswordCompromised } from "better-auth/plugins";
import { FormValidationException } from "@/shared/model/form-validation-exception.model";
import { ServiceException } from "@/shared/model/service.exception.model";

export const COMPROMISED_PASSWORD_MESSAGE = "This password appears in known data breaches. Choose a different one.";

/**
 * Have I Been Pwned also covers common passwords; only the first five characters of the SHA-1 hash leave the server.
 * Registration runs outside Better Auth's routes, where the plugin guards changes and resets.
 */
export async function assertPasswordNotCompromised(password: string): Promise<void> {
    let compromised: boolean;
    try {
        compromised = await isPasswordCompromised(password);
    } catch {
        // Fails closed like the plugin: an unchecked password is not accepted.
        throw new ServiceException("Couldn't check this password against known breaches. Try again in a minute.");
    }
    if (compromised) {
        throw new FormValidationException(COMPROMISED_PASSWORD_MESSAGE, { password: [COMPROMISED_PASSWORD_MESSAGE] });
    }
}
