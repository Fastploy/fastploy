import { compare, getRounds } from "bcrypt";
import { CryptoUtils } from "../utils/crypto.utils";
import { bcryptBase64, proxyProtection } from "./proxy-protection.utils";

beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "proxy-protection-test-secret");
    vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
});
afterEach(() => vi.unstubAllEnvs());

const app = (protection: string, logins: { id: string; username: string; password: string }[] = []) => ({
    id: "app-1",
    protection,
    appBasicAuths: logins,
});

describe("proxyProtection", () => {
    it("leaves an open App open", async () => {
        await expect(proxyProtection(app("NONE"))).resolves.toBeNull();
    });

    it("sends team login's verify address and cookie, nothing secret", async () => {
        await expect(proxyProtection(app("TEAM"))).resolves.toEqual({
            kind: "team",
            logins: [],
            verifyUrl: "https://app.fastploy.test/api/route-auth/verify?app=app-1",
            cookie: "__Host-fastploy-app-1",
        });
    });

    it("sends each password only as a bcrypt hash, the same each time, which the proxy's bcrypt reads too", async () => {
        const logins = [
            { id: "login-1", username: "team", password: "s3cret" },
            { id: "login-2", username: "ops", password: CryptoUtils.encrypt("other password") },
            { id: "login-3", username: "file", password: "" },
        ];
        const protection = await proxyProtection(app("PASSWORD", logins));
        expect(protection).toMatchObject({ kind: "password", verifyUrl: null, cookie: null });
        const hashes = protection?.logins ?? [];
        expect(hashes.map(({ username }) => username)).toEqual(["team", "ops"]);
        // proxy/internal/middleware/protection_test.go checks this exact hash with Go's bcrypt.
        expect(hashes[0].passwordHash).toBe("$2b$10$xn49yC0KJJvyjVYk2pvEJuhFkbRRS2aYdRnN.2MjtT5NOTx0uBItu");
        expect(getRounds(hashes[0].passwordHash)).toBe(10);
        expect(await compare("s3cret", hashes[0].passwordHash)).toBe(true);
        expect(await compare("other password", hashes[1].passwordHash)).toBe(true);
        expect(JSON.stringify(protection)).not.toMatch(/s3cret|other password/);

        const again = await proxyProtection(app("PASSWORD", [{ ...logins[0], id: "login-9" }]));
        expect(again?.logins[0].passwordHash).not.toBe(hashes[0].passwordHash);
        expect((await proxyProtection(app("PASSWORD", logins.slice(0, 1))))?.logins).toEqual(hashes.slice(0, 1));
    });

    it("lets nobody in when password protection has no login yet", async () => {
        await expect(proxyProtection(app("PASSWORD"))).resolves.toEqual({
            kind: "password",
            logins: [],
            verifyUrl: null,
            cookie: null,
        });
    });
});

it("writes a salt in bcrypt's base64", () => {
    expect(bcryptBase64(new Uint8Array(16))).toBe("......................");
    expect(bcryptBase64(new Uint8Array(16).fill(255))).toBe("999999999999999999999u");
});
