import { cloudflareCovers } from "./domain.model";

describe("cloudflareCovers", () => {
    it("covers the zone and one level below it, counted from the zone's name", () => {
        expect(cloudflareCovers("example.com", "example.com")).toBe(true);
        expect(cloudflareCovers("shop.example.com", "example.com")).toBe(true);
        expect(cloudflareCovers("eu.shop.example.com", "example.com")).toBe(false);
        expect(cloudflareCovers("shop.other.com", "example.com")).toBe(false);
        expect(cloudflareCovers("notexample.com", "example.com")).toBe(false);
        // A Domain app.example.com added in the zone example.com: its own labels are already one level down.
        expect(cloudflareCovers("web.app.example.com", "example.com")).toBe(false);
        expect(cloudflareCovers("web.app.example.com", "app.example.com")).toBe(true);
    });

    it("covers nothing while the zone's name is unknown", () => {
        expect(cloudflareCovers("example.com", null)).toBe(false);
        expect(cloudflareCovers("shop.example.com", undefined)).toBe(false);
    });
});
