import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { fastployFileJsonSchema, parseFastployFile } from "@/shared/utils/fastploy-file.utils";

type Example = Record<string, unknown>;
type Schema = { properties?: Record<string, Schema>; additionalProperties?: Schema };

const repository = path.join(import.meta.dirname, "..", "..", "..", "..");
const fileKeys = (fastployFileJsonSchema("https://example.test/schema.json") as Schema).properties ?? {};
const serviceKeys = fileKeys.services?.additionalProperties?.properties ?? {};

/** The docs' other YAML is a step, a job or a workflow of a CI service. */
const isForCi = (value: Example) =>
    Array.isArray(value) ||
    ["on", "jobs"].some((key) => key in value) ||
    Object.values(value).some((entry) => typeof entry === "object" && entry !== null && "script" in entry);

const publicDocs = readdirSync(path.join(repository, "public", "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `public/docs/${name}`);

const examples = [...publicDocs, "docs/fastploy-yaml.md"]
    .flatMap((file) => {
        const text = readFileSync(path.join(repository, file), "utf8");
        return [...text.matchAll(/^```ya?ml\n([\s\S]*?)^```/gm)].map(({ 1: yaml, index }) => ({
            at: `${file}:${text.slice(0, index).split("\n").length}`,
            value: parse(yaml) as Example,
        }));
    })
    .filter(({ value }) => !isForCi(value));

/** An example shows a file, some services by name, or some keys of one service. */
function wholeFile(value: Example) {
    const keys = Object.keys(value);
    if (keys.some((key) => key in fileKeys)) return { version: 1, ...value };
    if (keys.some((key) => key in serviceKeys)) return { version: 1, services: { web: { port: 3000, ...value } } };
    return { version: 1, services: value };
}

describe("the docs' fastploy.yaml examples", () => {
    it("are found in the public docs and the developer docs", () => {
        expect(examples.map(({ at }) => at.split("/")[0])).toEqual(expect.arrayContaining(["public", "docs"]));
    });

    it.each(examples)("$at is valid", ({ value }) => {
        expect(parseFastployFile(JSON.stringify(wholeFile(value))).issues).toEqual([]);
    });
});
