import { templateOptions } from "@/shared/templates/all.templates";
import { templateDetail } from "./template-detail.utils";

const option = (name: string) => {
    const found = templateOptions.find((template) => template.name === name);
    if (!found) throw new Error(`No template ${name}`);
    return found;
};

describe("templateDetail", () => {
    it("names the recommended version it is added on beside what the database is for", () => {
        expect(templateDetail(option("MySQL"))).toBe("Version 9.7 · Relational SQL database");
        expect(templateDetail({ ...option("Redis"), versions: [] })).toBe(option("Redis").description);
    });

    it("names the first version when none is recommended", () => {
        const mysql = option("MySQL");
        const versions = mysql.versions.map((version) => ({ ...version, recommended: false }));
        expect(templateDetail({ ...mysql, versions })).toBe(`Version ${versions[0]?.value} · ${mysql.description}`);
    });
});
