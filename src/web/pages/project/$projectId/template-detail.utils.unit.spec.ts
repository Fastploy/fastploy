import { templateOptions } from "@/shared/templates/all.templates";
import { recommendedVersion, templateDetail, versionLabel } from "./template-detail.utils";

const option = (name: string) => {
    const found = templateOptions.find((template) => template.name === name);
    if (!found) throw new Error(`No template ${name}`);
    return found;
};

describe("templateDetail", () => {
    it("names every version a database is offered on beside what it is for", () => {
        expect(templateDetail(option("MySQL"))).toBe("Version 9.7 or 8.4 · Relational SQL database");
        expect(templateDetail({ ...option("Redis"), versions: [] })).toBe(option("Redis").description);
    });
});

describe("recommendedVersion", () => {
    it("starts on the recommended version, else the first, else none", () => {
        const postgres = option("PostgreSQL");
        expect(recommendedVersion(postgres)).toBe("18");
        const versions = postgres.versions.map((version) => ({ ...version, recommended: false }));
        expect(recommendedVersion({ ...postgres, versions })).toBe(versions[0]?.value);
        expect(recommendedVersion({ ...postgres, versions: [] })).toBeUndefined();
    });
});

describe("versionLabel", () => {
    it("says which version is the newest and which is recommended, with the release each runs", () => {
        const { versions } = option("PostgreSQL");
        expect(versions.map((version) => versionLabel(version, versions))).toEqual([
            "PostgreSQL 18 · 18.7 · recommended",
            "PostgreSQL 19 · 19.0 · newest",
        ]);
        const mysql = option("MySQL").versions;
        expect(mysql.map((version) => versionLabel(version, mysql))).toEqual([
            "MySQL 9.7 · 9.7.4.1 · newest, recommended",
            "MySQL 8.4 · 8.4.13.1",
        ]);
    });

    it("calls a single version neither newest nor anything else it isn't", () => {
        const [only] = option("ClickHouse").versions;
        if (!only) throw new Error("ClickHouse has no version");
        expect(versionLabel(only, [only])).toBe(`${only.label} · ${only.release} · recommended`);
        expect(versionLabel({ ...only, recommended: false }, [only])).toBe(`${only.label} · ${only.release}`);
    });

    it("orders series by their numbers, so 8.10 is newer than 8.4", () => {
        const of = (value: string) => ({ value, label: `MySQL ${value}`, release: `${value}.0`, recommended: false });
        const versions = [of("8.4"), of("8.10")];
        expect(versionLabel(of("8.10"), versions)).toBe("MySQL 8.10 · 8.10.0 · newest");
        expect(versionLabel(of("8.4"), versions)).toBe("MySQL 8.4 · 8.4.0");
    });
});
