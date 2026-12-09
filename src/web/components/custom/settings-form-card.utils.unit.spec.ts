import { isSameValue, snapshotValues } from "./settings-form-card.utils";

describe("snapshotValues", () => {
    it("copies arrays, plain objects and dates, so editing the original leaves the copy as it was", () => {
        const values = { name: "api", ports: [{ port: 80, tags: ["a"] }], at: new Date("2026-11-24T00:00:00Z") };
        const copy = snapshotValues(values);
        values.ports[0].tags.push("b");
        values.ports.push({ port: 443, tags: [] });
        values.at.setUTCFullYear(2030);
        expect(copy).toEqual({ name: "api", ports: [{ port: 80, tags: ["a"] }], at: new Date("2026-11-24T00:00:00Z") });
    });

    it("keeps anything that is not plain data, such as a file, as the same object", () => {
        const file = new Blob(["x"]);
        expect(snapshotValues({ file }).file).toBe(file);
        expect(snapshotValues(null)).toBeNull();
    });
});

describe("isSameValue", () => {
    it.each([
        ["equal text", "a", "a"],
        ["equal nested values", { tags: ["a"], limits: { cpu: 1 } }, { tags: ["a"], limits: { cpu: 1 } }],
        ["the same time", new Date(5), new Date(5)],
        ["NaN", Number.NaN, Number.NaN],
    ])("finds %s the same", (_name, a, b) => {
        expect(isSameValue(a, b)).toBe(true);
    });

    it.each([
        ["other text", "a", "b"],
        ["a changed array item", ["a", "b"], ["a", "c"]],
        ["a longer array", ["a"], ["a", "b"]],
        ["an array and an object", ["a"], { 0: "a" }],
        ["an added key", { a: 1 }, { a: 1, b: undefined }],
        ["a key named differently", { a: 1 }, { b: 1 }],
        ["another time", new Date(5), new Date(6)],
        ["a value and nothing", "", undefined],
        ["an object and null", {}, null],
        ["a file and a copy of it", new Blob(["x"]), new Blob(["x"])],
    ])("tells %s apart", (_name, a, b) => {
        expect(isSameValue(a, b)).toBe(false);
    });
});
