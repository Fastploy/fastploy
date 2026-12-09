import { ComputeRegistrationTokenUtils } from "./compute-registration-token.utils";

describe("ComputeRegistrationTokenUtils", () => {
    beforeEach(() => {
        process.env.BETTER_AUTH_SECRET = "registration-test-secret";
    });

    it("creates a readable 80-bit setup code", () => {
        for (let index = 0; index < 1_000; index += 1) {
            expect(ComputeRegistrationTokenUtils.generate()).toMatch(/^FP-[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){3}$/);
        }
    });

    it("uses a deterministic keyed hash without storing the raw token", () => {
        const token = ComputeRegistrationTokenUtils.generate();
        const hash = ComputeRegistrationTokenUtils.hash(token);
        expect(hash).toHaveLength(64);
        expect(hash).not.toContain(token);
        expect(ComputeRegistrationTokenUtils.hash(token)).toBe(hash);
        expect(() => ComputeRegistrationTokenUtils.hash(`${token}X`)).toThrow("invalid");
        expect(ComputeRegistrationTokenUtils.hash(token.toLowerCase().replaceAll("-", " "))).toBe(hash);
    });
});
