import * as fc from "fast-check";
import { referenceName, referenceVariable } from "@/shared/utils/reference-variable.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";

/** Checked here, beside the server's App IDs, since src/shared imports only src/shared. */
const SERVICE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const app = (name: string) => ({ id: ResourceNameUtils.toAppId(name), name });

describe("referenceName", () => {
    it.each([
        ["db", "db"],
        ["PostgreSQL", "postgresql"],
        ["Docmost PostgreSQL", "docmost-postgresql"],
        ["PostgreSQL 2", "postgresql-2"],
        ["my_api", "my-api"],
        [" draw.io ", "draw-io"],
    ])("names %j as %j", (name, expected) => {
        expect(referenceName(app(name))).toBe(expected);
    });

    it("names an App whose name has no ASCII letter or digit after its ID, which stays as the App is renamed", () => {
        expect(referenceName({ id: "app--1a2b3c4d", name: "日本" })).toBe("app-1a2b3c4d");
        expect(referenceName({ id: "app--1a2b3c4d", name: "データベース" })).toBe("app-1a2b3c4d");
        expect(referenceName({ id: "app--5e6f7a8b", name: "日本" })).toBe("app-5e6f7a8b");
    });

    it("gives every App a service name references accept, that names itself", async () => {
        await fc.assert(
            fc.property(fc.string(), (name) => {
                const reference = referenceName(app(name));
                expect(reference).toMatch(SERVICE_NAME);
                expect(referenceName({ id: "app-other", name: reference })).toBe(reference);
            }),
        );
    });

    it("tells Apps without a usable name apart", async () => {
        const unusable = fc.string().filter((name) => !/[a-z0-9]/i.test(name));
        await fc.assert(
            fc.property(unusable, unusable, (first, second) => {
                expect(referenceName(app(first))).not.toBe(referenceName(app(second)));
            }),
        );
    });
});

it("spells a reference variable", () => {
    expect(referenceVariable("db", "DATABASE_URL")).toBe(["$", "{{db.DATABASE_URL}}"].join(""));
});
