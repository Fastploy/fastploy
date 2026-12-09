import { configuredPublicOrigin, getPublicOrigin, requiredPublicOrigin } from "./public-origin.utils";

describe("getPublicOrigin", () => {
    const originalPublicUrl = process.env.PUBLIC_URL;

    afterEach(() => {
        process.env.PUBLIC_URL = originalPublicUrl;
    });

    it("uses the configured public URL behind an internal proxy", () => {
        process.env.PUBLIC_URL = "https://dev.fastploy.com/";

        expect(getPublicOrigin("http://localhost:3000/api/server-setup/compute.sh")).toBe("https://dev.fastploy.com");
        expect(requiredPublicOrigin()).toBe("https://dev.fastploy.com");
    });

    it("falls back to the request origin without public configuration", () => {
        delete process.env.PUBLIC_URL;

        expect(configuredPublicOrigin()).toBeUndefined();
        expect(getPublicOrigin("https://fastploy.example/api/server-setup/compute.sh")).toBe(
            "https://fastploy.example",
        );
    });

    it("refuses to guess an origin where the request cannot supply one", () => {
        process.env.PUBLIC_URL = "";

        expect(() => requiredPublicOrigin()).toThrow("PUBLIC_URL is not configured.");
    });
});
