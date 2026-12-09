import { shortImageLabel } from "./app-source.utils";

const SHA1 = "be5b342cef62213ac22c93af6aa87e4de3ae70a4";
const SHA256 = "a3ed95caeb02ffe68cdd9fd84406680ae93d633cb16422d00e8a7c22955b46d4";

describe("shortImageLabel", () => {
    it("keeps the last path segment and cuts a commit hash in the tag to seven characters", () => {
        expect(shortImageLabel(`ghcr.io/zeeli-dev/web:main-${SHA1}`)).toBe("web:main-be5b342");
        expect(shortImageLabel(`ghcr.io/zeeli-dev/web:${SHA1}`)).toBe("web:be5b342");
        expect(shortImageLabel(`registry.example.com:5000/acme/api:${SHA256}`)).toBe("api:a3ed95c");
    });

    it("drops a pinned digest and leaves ordinary tags and names alone", () => {
        expect(shortImageLabel(`postgres:17@sha256:${SHA256}`)).toBe("postgres:17");
        expect(shortImageLabel("nginx")).toBe("nginx");
        expect(shortImageLabel("acme/web:v1.2.3")).toBe("web:v1.2.3");
        // Hex runs that are not a full hash stay whole.
        expect(shortImageLabel("web:deadbeef")).toBe("web:deadbeef");
        expect(shortImageLabel(`web:${SHA1}0`)).toBe(`web:${SHA1}0`);
    });
});
