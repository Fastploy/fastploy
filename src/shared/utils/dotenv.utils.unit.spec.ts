import { dotenvValue, mergeDotenv, parseDotenv, serializeDotenv, UNKEPT_VALUE } from "./dotenv.utils";

it("reads comments, export, quotes and a later line for the same name", () => {
    expect(parseDotenv("# note\nexport A=1 # trailing\nB=\"x\\ny\"\nC='#kept'\nA=2")).toEqual([
        { name: "A", value: "2" },
        { name: "B", value: "x\ny" },
        { name: "C", value: "#kept" },
    ]);
});

it("keeps the order the text gives", () => {
    expect(parseDotenv("B=2\nA=1").map(({ name }) => name)).toEqual(["B", "A"]);
});

it.each([
    ["plain", "plain"],
    ["", ""],
    ["two words", "'two words'"],
    ["it's", '"it\'s"'],
    ["line\nbreak", "'line\nbreak'"],
    ["\r", undefined],
])("quotes %j as %j", (value, quoted) => {
    expect(dotenvValue(value)).toBe(quoted);
});

it("writes entries that read back unchanged, skipping those without a name", () => {
    const entries = [
        { name: "A", value: "two words" },
        { name: "B", value: "line\nbreak" },
        { name: " ", value: "dropped" },
    ];
    const text = serializeDotenv(entries);
    expect(text).toBe("A='two words'\nB='line\nbreak'");
    expect(parseDotenv(text)).toEqual(entries.slice(0, 2));
});

it("merges entries into text: a name it has is replaced, the rest are added at the end", () => {
    expect(
        mergeDotenv("A=1\nB=2", [
            { name: "B", value: "20" },
            { name: "C", value: "3" },
        ]),
    ).toBe("A=1\nB=20\nC=3");
});

it("writes a value no quoting keeps as one the server refuses, never cut short", () => {
    const value = "'\"`#";
    expect(serializeDotenv([{ name: "A", value }])).toBe(`A=${UNKEPT_VALUE}`);
});
