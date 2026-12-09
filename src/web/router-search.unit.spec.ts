import { parseSearch, stringifySearch } from "./router-search";

describe("search parameters", () => {
    it("keeps every value as a string, repeated parameters in order", () => {
        expect(parseSearch("?tab=2&services=api&services=worker&flag=true")).toEqual({
            tab: "2",
            services: ["api", "worker"],
            flag: "true",
        });
    });

    it("writes them back as the URL had them, leaving out what is unset", () => {
        expect(stringifySearch({ tab: "2", services: ["api", "worker"], gone: undefined })).toBe(
            "?tab=2&services=api&services=worker",
        );
        expect(stringifySearch({})).toBe("");
    });
});
