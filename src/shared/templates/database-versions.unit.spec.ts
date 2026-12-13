import { databaseTemplates } from "./all.templates";
import { databaseVersionOfApp, findDatabaseVersion, versionRefusal } from "./database-versions";

const templateOf = (appType: string) => {
    const template = databaseTemplates.find(({ templates }) => templates[0]?.appModel.appType === appType);
    if (!template) throw new Error(`No ${appType} template.`);
    return template;
};
const mysql = templateOf("MYSQL");
const postgres = templateOf("POSTGRES");

describe("database versions", () => {
    it("finds a version by its series, a release of it, or a major with one series", () => {
        expect(findDatabaseVersion(mysql, "8.4")?.label).toBe("MySQL 8.4");
        expect(findDatabaseVersion(mysql, "8.4.20")?.value).toBe("8.4");
        expect(findDatabaseVersion(mysql, "9")?.value).toBe("9.7");
        expect(findDatabaseVersion(mysql, "8.0")).toBeUndefined();
        expect(findDatabaseVersion(postgres, "19")?.label).toBe("PostgreSQL 19");
        expect(versionRefusal(mysql)).toBe("Fastploy runs MySQL 9.7 or MySQL 8.4.");
    });

    it("reads the version a stored database runs: PostgreSQL by its major, any other by its image's tag", () => {
        const app = (containerImageSource: string | null, postgresMajor: number | null = null) => ({
            containerImageSource,
            postgresMajor,
        });
        expect(databaseVersionOfApp(mysql, app(mysql.versions?.[1]?.image ?? null))?.value).toBe("8.4");
        expect(databaseVersionOfApp(mysql, app("mysql:8.4.15"))?.value).toBe("8.4");
        expect(databaseVersionOfApp(mysql, app("mysql:8.0.36"))).toBeUndefined();
        expect(databaseVersionOfApp(mysql, app(null))).toBeUndefined();
        expect(databaseVersionOfApp(postgres, app(null, 19))?.value).toBe("19");
        expect(databaseVersionOfApp(postgres, app(null))).toBeUndefined();
    });
});
