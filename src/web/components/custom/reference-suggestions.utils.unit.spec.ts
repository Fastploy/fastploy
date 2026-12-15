import { insertReference, matchingReferences, referenceQuery } from "./reference-suggestions.utils";

/** `${{…`, spelled out so it isn't mistaken for a template placeholder. */
const open = (inner = "") => `$${"{{"}${inner}`;

it.each([
    [open(), 3, { start: 0, query: "" }],
    [`postgres://${open("db.PA")}`, 19, { start: 11, query: "db.PA" }],
    [`${open("a.B")}}} and ${open("c")}`, 17, { start: 13, query: "c" }],
])("reads the reference being typed in %j", (text, caret, expected) => {
    expect(referenceQuery(text, caret)).toEqual(expected);
});

it.each([
    ["no reference", 12],
    [`${open("db.URL")}}}`, 11],
    [`${open("db")} more`, 10],
])("finds nothing being typed in %j", (text, caret) => {
    expect(referenceQuery(text, caret)).toBeUndefined();
});

const options = [
    { service: "environment", name: "API_KEY" },
    { service: "postgres", name: "DATABASE_URL" },
    { service: "web", name: "POSTGRES_HOST" },
];

it("matches anywhere in service.NAME, those that start with the query first", () => {
    expect(matchingReferences(options, "post").map(({ service }) => service)).toEqual(["postgres", "web"]);
    expect(matchingReferences(options, "")).toHaveLength(3);
    expect(matchingReferences(options, "", 1)).toHaveLength(1);
    expect(matchingReferences(options, "nothing")).toEqual([]);
});

it("replaces what was typed with the whole reference, and a closing }} right after it", () => {
    const reference = `${open("postgres.DATABASE_URL")}}}`;
    expect(insertReference(`x=${open("pos")}`, 2, 8, options[1])).toEqual({
        text: `x=${reference}`,
        caret: 2 + reference.length,
    });
    expect(insertReference(`${open("pos")}}} tail`, 0, 6, options[1]).text).toBe(`${reference} tail`);
});
