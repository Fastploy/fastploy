import { domainOf, hostnameSuggestions } from "./domain-edit.utils";

const domains = [
    { name: "example.com", status: "VERIFIED" as const },
    { name: "shop.example.com", status: "VERIFIED" as const },
    { name: "pending.example", status: "PENDING" as const },
];

describe("domainOf", () => {
    it("finds the most specific domain a hostname is below, or the domain itself", () => {
        expect(domainOf("www.shop.example.com", domains)?.name).toBe("shop.example.com");
        expect(domainOf("example.com", domains)?.name).toBe("example.com");
        expect(domainOf("www.other.example", domains)).toBeUndefined();
        expect(domainOf("notexample.com", domains)).toBeUndefined();
    });
});

describe("hostnameSuggestions", () => {
    it("offers a typed label below every verified domain, never a pending one", () => {
        expect(hostnameSuggestions("www", domains)).toEqual(["www.example.com", "www.shop.example.com"]);
    });

    it("narrows to the domains whose start is typed after the dot", () => {
        expect(hostnameSuggestions("api.sh", domains)).toEqual(["api.shop.example.com"]);
        expect(hostnameSuggestions("api.v2.", domains)).toEqual(["api.v2.example.com", "api.v2.shop.example.com"]);
    });

    it("offers a domain itself when its start is typed", () => {
        expect(hostnameSuggestions("exa", domains)).toEqual(["example.com", "exa.example.com", "exa.shop.example.com"]);
    });

    it("offers nothing for an empty field or a hostname already below a domain", () => {
        expect(hostnameSuggestions("  ", domains)).toEqual([]);
        expect(hostnameSuggestions("www.example.com", domains)).toEqual([]);
    });
});
