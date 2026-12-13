import type { DatabaseVersionOption, TemplateOption } from "@/shared/model/app-template.model";
import { templateOptions } from "@/shared/templates/all.templates";
import { databaseSetupDefaults, databaseSetupSchema, templateDetail, versionDetail } from "./database-setup.utils";

const option = (name: string) => {
    const found = templateOptions.find((template) => template.name === name);
    if (!found) throw new Error(`No template ${name}`);
    return found;
};

const version = (value: string, release: string, recommended = false): DatabaseVersionOption => ({
    value,
    label: `PostgreSQL ${value}`,
    release,
    recommended,
});

describe("databaseSetupDefaults", () => {
    it("starts on the recommended version at the template's size", () => {
        expect(databaseSetupDefaults(option("MySQL"))).toEqual({
            version: "9.7",
            cpuReservation: 500,
            memoryReservation: 512,
            volumeSize: 2_048,
        });
    });
});

describe("databaseSetupSchema", () => {
    const setup = { version: "8.4", cpuReservation: null, memoryReservation: 1_024, volumeSize: 4_096 };

    it("takes a version the template offers, no reservation, and a Volume within bounds", () => {
        expect(databaseSetupSchema(option("MySQL")).parse(setup)).toEqual(setup);
    });

    it("refuses another version, a reservation below the smallest and a Volume below the engine's floor", () => {
        const issues = (template: TemplateOption, value: object) =>
            databaseSetupSchema(template)
                .safeParse({ ...setup, ...value })
                .error?.issues.map(({ path, message }) => `${path.join(".")}: ${message}`);
        expect(issues(option("MySQL"), { version: "5.7" })).toEqual(["version: Choose a version."]);
        expect(issues(option("MySQL"), { cpuReservation: 50 })).toEqual([
            "cpuReservation: Reserve at least 0.1 CPU, or none.",
        ]);
        expect(issues(option("PostgreSQL"), { version: "18", volumeSize: 2_048 })).toEqual([
            "volumeSize: A PostgreSQL Volume needs at least 4 GB.",
        ]);
        expect(issues(option("MySQL"), { volumeSize: 512 })).toEqual([
            "volumeSize: A MySQL Volume needs at least 1 GB.",
        ]);
        expect(issues(option("MySQL"), { volumeSize: 32 * 1_024 * 1_024 })).toEqual([
            "volumeSize: A Volume holds at most 16 TB.",
        ]);
    });
});

describe("versionDetail", () => {
    const versions = [version("18", "18.7", true), version("19", "19.0"), version("17", "17.6")];

    it("names the release, and says which is recommended and which still waits for its first fixes", () => {
        expect(versions.map((each) => versionDetail(each, versions))).toEqual([
            "Runs 18.7, recommended",
            "Runs 19.0, newest; its first fixes are still to come",
            "Runs 17.6",
        ]);
    });

    it("orders series by their numbers, not as decimals", () => {
        const redis = [version("8.4", "8.4.2", true), version("8.10", "8.10.2")];
        expect(versionDetail(redis[1], redis)).toBe("Runs 8.10.2, newest; its first fixes are still to come");
    });
});

describe("templateDetail", () => {
    it("names the versions to choose from beside what the database is for", () => {
        expect(templateDetail(option("MySQL"))).toBe("Version 9.7 or 8.4 · Relational SQL database");
        expect(templateDetail({ ...option("Redis"), versions: [] })).toBe(option("Redis").description);
    });
});
