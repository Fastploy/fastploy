import { FormValidationException } from "@/shared/model/form-validation-exception.model";
import { ServiceException } from "@/shared/model/service.exception.model";

const compromised = vi.hoisted(() => vi.fn());
vi.mock("better-auth/plugins", () => ({ isPasswordCompromised: compromised }));

import { assertPasswordNotCompromised, COMPROMISED_PASSWORD_MESSAGE } from "./password-policy.utils";

describe("Breached password screening", () => {
    it("accepts a password Have I Been Pwned does not know", async () => {
        compromised.mockResolvedValue(false);
        await expect(assertPasswordNotCompromised("a-password-nobody-leaked")).resolves.toBeUndefined();
    });

    it("rejects a breached password on the password field", async () => {
        compromised.mockResolvedValue(true);
        const failure = assertPasswordNotCompromised("passwordpassword");
        await expect(failure).rejects.toBeInstanceOf(FormValidationException);
        await expect(failure).rejects.toMatchObject({ errors: { password: [COMPROMISED_PASSWORD_MESSAGE] } });
    });

    it("refuses the password when the check cannot run", async () => {
        compromised.mockRejectedValue(new Error("Failed to check password"));
        const failure = assertPasswordNotCompromised("a-password-nobody-leaked");
        await expect(failure).rejects.toBeInstanceOf(ServiceException);
        await expect(failure).rejects.toThrow("check this password against known breaches");
    });
});
