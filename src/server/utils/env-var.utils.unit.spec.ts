import { parseEnv } from "node:util";
import * as fc from "fast-check";
import { ServiceException } from "@/shared/model/service.exception.model";
import { parseDotenv, serializeDotenv, UNKEPT_VALUE } from "@/shared/utils/dotenv.utils";
import { EnvVarUtils } from "./env-var.utils";

/** Texts where readers of dotenv tend to differ: the dashboard reads with `parseDotenv`, the server with `parseEnv`. */
const CORPUS = [
    "A='ab#c",
    'A="ab#c',
    "A=`ab#c",
    "A='ab #c  \nB=1",
    'A="unclosed # c',
    "A=ab #c",
    "A=ab#c",
    "A= 'x' ",
    "A='x'y",
    'A="a\\nb"',
    'A="a\nb"\nB=2',
    "A='unclosed\nB=2'",
    'A="x\r\ny"',
    "A=a\\nb",
    'A=""',
    "A= # c",
    'A="x#y"',
    'A="x" # c',
    "export A=1",
    " export  A=1",
    " A = 1 ",
    "#A=1",
    "A",
    "A=1\nA=2",
    "A==b",
    "A=b=c",
    "A=  spaced  ",
    "A=1 \t# c",
    "A='x' # c\nB='y",
    "A='ab \t\nB=1",
    "A='ab  \n",
    "A=x\\\nB=1",
    "A=`a'b\"c`",
    "\nA=1\n\n",
    "A= \nB=1",
    "A=\t\n\n x # c",
    "A= \n#c\nB=1",
    "A=\nB=1",
    "A=\u00a0x\u00a0",
    "A=\ufeffx\ufeff",
    "A=\fx\v",
    "A=x\u2028",
    " A\u00a0=1",
    "export\tA=1",
    "export  A=1",
    "=a=1",
    "\t=A=\r",
    "'1\n=A='",
    "A=x\t \n\u00a0\n",
];

it.each(CORPUS)("reads %j in the dashboard as the server does", (text) => {
    expect(Object.fromEntries(parseDotenv(text).map(({ name, value }) => [name, value]))).toEqual({
        ...parseEnv(text),
    });
});

it("reads the mark the dashboard writes for a value no quoting keeps", () => {
    expect(parseEnv(serializeDotenv([{ name: "A", value: "'\"`#" }]))).toEqual({ A: UNKEPT_VALUE });
});

/** `${NAME}`, spelled out so it isn't mistaken for a template placeholder. */
const braced = (inner: string) => ["$", "{", inner, "}"].join("");
const ref = braced("{environment.DATABASE_URL}");

describe("EnvVarUtils.parse", () => {
    it("reads quoted, multiline and plain values as parseEnv does, without expanding anything", () => {
        const text = [
            "# comment",
            "export PLAIN=a=b=c",
            "SPACED = hello world ",
            `SINGLE='it $HOME ${braced("X")} $(Y) $$'`,
            'DOUBLE="line one\\nline two"',
            "MULTI='-----BEGIN KEY-----",
            "abc",
            "-----END KEY-----'",
            'BACKTICK=`say "it\'s"`',
            "EMPTY=",
            `REF=${ref}`,
        ].join("\n");

        expect(EnvVarUtils.parse(text)).toEqual({
            PLAIN: "a=b=c",
            SPACED: "hello world",
            SINGLE: `it $HOME ${braced("X")} $(Y) $$`,
            DOUBLE: "line one\nline two",
            MULTI: "-----BEGIN KEY-----\nabc\n-----END KEY-----",
            BACKTICK: `say "it's"`,
            EMPTY: "",
            REF: ref,
        });
    });

    it.each([
        ["1ABC=x", '"1ABC" is not a valid variable name'],
        ["MY-VAR=x", '"MY-VAR" is not a valid variable name'],
        ["A.B=x", '"A.B" is not a valid variable name'],
        ["NUL='a\0b'", "NUL contains a NUL character"],
    ])("rejects %j", (text, message) => {
        expect(() => EnvVarUtils.parse(text)).toThrow(ServiceException);
        expect(() => EnvVarUtils.parse(text)).toThrow(message);
    });

    it.each([
        ["A=1\nFOO\nB=2", 'Line 2 has no "="'],
        ["FOO BAR", 'Line 1 has no "="'],
        ["A=1\r\n\r\n  typo  \r\nB=2", 'Line 3 has no "="'],
        ['A="unclosed\nFOO\nB=2', 'Line 2 has no "="'],
        ["A=1\n=value\nB=2", 'Line 2 has no variable name before "="'],
        ["KEY=  \nNEXT=1", 'Line 1: KEY has only spaces after "=", so the next line would become its value'],
    ])("names the line parseEnv would skip or misread in %j", (text, message) => {
        expect(() => EnvVarUtils.parse(text)).toThrow(ServiceException);
        expect(() => EnvVarUtils.parse(text)).toThrow(message);
    });

    it("reports every such line at once", () => {
        expect(() => EnvVarUtils.parse("ONE\nA=1\nTWO")).toThrow(
            'Line 1 has no "=". Write each variable as NAME=value. Line 3 has no "=". Write each variable as NAME=value.',
        );
    });

    it("never reports lines inside quoted values, comments or blank lines", () => {
        const text = [
            "  # indented comment",
            "",
            "PEM='-----BEGIN KEY-----",
            "no equals here",
            "-----END KEY-----'",
            'NOTE="first',
            "second",
            'third" trailing words',
            "TICK=`a",
            "b`",
            "EMPTY=",
            "   ",
            "\tLAST = x ",
            "TAIL=   ",
        ].join("\n");

        expect(EnvVarUtils.parse(text)).toEqual({
            PEM: "-----BEGIN KEY-----\nno equals here\n-----END KEY-----",
            NOTE: "first\nsecond\nthird",
            TICK: "a\nb",
            EMPTY: "",
            LAST: "x",
            TAIL: "",
        });
    });
});

describe("EnvVarUtils.serialize", () => {
    const roundTrip = (variables: Record<string, string>) => {
        const text = EnvVarUtils.serialize(variables);
        expect(EnvVarUtils.parse(text)).toEqual(variables);
        expect({ ...parseEnv(text) }).toEqual(variables);
        return text;
    };

    it("leaves plain values unquoted and quotes the rest", () => {
        expect(
            roundTrip({
                URL: "postgres://u:p@db:5432/app?ssl=true",
                REF: ref,
                EMPTY: "",
                SPACES: "  padded  ",
                HASH: "a#b",
            }),
        ).toBe(
            [
                "URL=postgres://u:p@db:5432/app?ssl=true",
                `REF=${ref}`,
                "EMPTY=",
                "SPACES='  padded  '",
                "HASH='a#b'",
            ].join("\n"),
        );
    });

    it("keeps multiline values, dollars, backslashes and every quote style exact", () => {
        roundTrip({
            PEM: "-----BEGIN KEY-----\nabc\n-----END KEY-----\n",
            DOLLARS: `$HOME $(CMD) $$ ${braced("X")}`,
            BACKSLASH: "C:\\path\\n",
            SINGLE_QUOTE: "it's",
            SINGLE_AND_DOUBLE: `it's "quoted"`,
            ALL_QUOTES: `it's "quoted" \`cmd\` \\n`,
            JSON: '{"a":[1,2],"b":"c"}',
        });
    });

    it("refuses values no quoting can hold", () => {
        expect(() => EnvVarUtils.serialize({ CR: "a\rb" })).toThrow("CR cannot be written as variables text");
        expect(() => EnvVarUtils.serialize({ ALL: `' " \` #` })).toThrow(ServiceException);
        expect(() => EnvVarUtils.serialize({ ALL: `' " \`\nnext` })).toThrow(ServiceException);
    });
});

describe("EnvVarUtils.problem", () => {
    it("accepts a storable variable and names the problem otherwise", () => {
        expect(EnvVarUtils.problem("_OK_1", "anything\nat all")).toBeUndefined();
        expect(EnvVarUtils.problem("bad name", "x")).toContain("not a valid variable name");
        expect(EnvVarUtils.problem("NUL", "a\0b")).toContain("NUL character");
        // What the dashboard's table writes for a value no quoting keeps.
        expect(EnvVarUtils.problem("UNKEPT", "\0")).toContain("cannot be written as variables text");
        expect(EnvVarUtils.problem("CR", "\r")).toContain("carriage returns");
    });
});

describe("EnvVarUtils encryption", () => {
    beforeEach(() => vi.stubEnv("FP_ENCRYPTION_KEY", "test-key"));
    afterEach(() => vi.unstubAllEnvs());

    it("round-trips variables in order and never stores plaintext", () => {
        const variables = { B: "second\nline", A: "first $X", EMPTY: "" };
        const encrypted = EnvVarUtils.encrypt(variables);

        expect(encrypted.startsWith("v1:")).toBe(true);
        expect(encrypted).not.toContain("second");
        expect(EnvVarUtils.decrypt(encrypted)).toEqual(variables);
        expect(Object.keys(EnvVarUtils.decrypt(encrypted))).toEqual(["B", "A", "EMPTY"]);
    });

    it("reads nothing stored as no variables and refuses invalid ones", () => {
        expect(EnvVarUtils.decrypt(null)).toEqual({});
        expect(EnvVarUtils.decrypt(undefined)).toEqual({});
        expect(() => EnvVarUtils.encrypt({ "NOT-VALID": "x" })).toThrow(ServiceException);
    });
});

describe("EnvVarUtils properties", () => {
    const name = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,15}$/);
    /** Values rich in what dotenv treats specially: quotes, comment marks, escapes, line breaks and spaces. */
    const value = fc.oneof(fc.string(), fc.stringMatching(/^[a-z'"`#\\$= \t\n]{0,12}$/), fc.string({ unit: "binary" }));
    const variables = fc.dictionary(name, value, { maxKeys: 6 });

    it("reads back exactly the variables it writes, and never writes text that reads back as other variables", async () => {
        await fc.assert(
            fc.property(variables, (input) => {
                const writable = Object.entries(input).every(
                    ([key, text]) => EnvVarUtils.problem(key, text) === undefined,
                );
                if (!writable) {
                    expect(() => EnvVarUtils.parse(EnvVarUtils.serialize(input))).toThrow(ServiceException);
                    return;
                }
                const text = EnvVarUtils.serialize(input);
                expect(EnvVarUtils.parse(text)).toEqual(input);
                expect(EnvVarUtils.serialize(EnvVarUtils.parse(text))).toBe(
                    EnvVarUtils.serialize(
                        Object.fromEntries(Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1))),
                    ),
                );
            }),
        );
    });

    it("reads any text into storable variables or refuses it with a message", async () => {
        const text = fc.oneof(
            fc.string(),
            fc
                .array(fc.oneof(name, value, fc.constantFrom("=", "\n", "#", " ", '"', "'", "\r\n")), { maxLength: 12 })
                .map((parts) => parts.join("")),
        );
        await fc.assert(
            fc.property(text, (input) => {
                let parsed: Record<string, string> | undefined;
                try {
                    parsed = EnvVarUtils.parse(input);
                } catch (error) {
                    expect(error).toBeInstanceOf(ServiceException);
                    expect((error as Error).message).not.toBe("");
                }
                for (const [key, text] of Object.entries(parsed ?? {}))
                    expect(EnvVarUtils.problem(key, text)).toBeUndefined();
            }),
        );
    });
});

const asRecord = (text: string) => Object.fromEntries(parseDotenv(text).map(({ name, value }) => [name, value]));

describe("the dashboard's dotenv reader", () => {
    it.each([
        ["A=1\nB=two words", "plain values"],
        ["# a comment\n\nexport TOKEN=abc # trailing\n", "comments and export"],
        ["KEY='single # kept'\nOTHER=\"line\\nbreak\"", "quotes"],
        ['MULTI="first\nsecond"\nNEXT=3', "a quoted value over two lines"],
        ["A=1\nA=2", "a repeated name"],
        ["EMPTY=\nAFTER=x", "an empty value"],
        [`URL=${"$"}{{db.DATABASE_URL}}`, "a reference variable"],
        ["no equals here\nB=1", "a line without ="],
        ["A=1\r\nB=2\r\n", "carriage returns"],
    ])("reads %j as parseEnv does (%s)", (text) => {
        expect(asRecord(text)).toEqual({ ...parseEnv(text) });
    });

    it("reads back what the server writes", async () => {
        await fc.assert(
            fc.property(fc.dictionary(fc.stringMatching(/^[A-Z_][A-Z0-9_]{0,8}$/), fc.string()), (variables) => {
                let text: string;
                try {
                    text = EnvVarUtils.serialize(variables);
                } catch {
                    return;
                }
                expect(asRecord(text)).toEqual({ ...parseEnv(text) });
            }),
        );
    });
});
