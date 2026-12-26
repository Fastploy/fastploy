import { databaseTemplates } from "./all.templates";
import {
    databaseVersionOfApp,
    fileVersionText,
    findDatabaseVersion,
    findFileVersion,
    nextDatabaseRelease,
    versionRefusal,
} from "./database-versions";

const templateOf = (appType: string) => {
    const template = databaseTemplates.find(({ templates }) => templates[0]?.appModel.appType === appType);
    if (!template) throw new Error(`No ${appType} template.`);
    return template;
};
const mysql = templateOf("MYSQL");
const postgres = templateOf("POSTGRES");
/** MySQL as it would be with two series of one major, where the major alone names neither. */
const twoOfOneMajor = {
    ...mysql,
    versions: [
        { release: "9.7.4", image: "mysql:9.7.4" },
        { release: "9.6.1", image: "mysql:9.6.1" },
    ],
};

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

    it("reads a bare major only when it names exactly one series", () => {
        expect(findDatabaseVersion(twoOfOneMajor, "9")).toBeUndefined();
        expect(databaseVersionOfApp(twoOfOneMajor, { containerImageSource: "mysql:9", postgresMajor: null })).toBe(
            undefined,
        );
        expect(databaseVersionOfApp(mysql, { containerImageSource: "mysql:8", postgresMajor: null })?.value).toBe(
            "8.4",
        );
        expect(findFileVersion(twoOfOneMajor, "9.4")).toBeUndefined();
    });

    it("writes a file's version by its major where that names one series, and reads any version of that major", () => {
        expect(fileVersionText(mysql, "8.4")).toBe("8");
        expect(fileVersionText(postgres, "19")).toBe("19");
        expect(fileVersionText(twoOfOneMajor, "9.6")).toBe("9.6");
        expect(findFileVersion(mysql, "9.4")?.value).toBe("9.7");
        expect(findFileVersion(mysql, "5.7")).toBeUndefined();
        expect(findDatabaseVersion(mysql, "9.4")).toBeUndefined();
    });
});

describe("nextDatabaseRelease", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const versions = [
        { release: "9.7.4.1", image: `mysql:9.7.4.1@${digest}`, updatesFrom: ["8.4"] },
        { release: "8.4.13", image: `mysql:8.4.13@${digest}` },
    ];
    const offered = { ...mysql, versions };
    const next = (image: string | null) => nextDatabaseRelease(offered, image)?.release;

    it("offers the newer release of its own series first, then the series that takes over its data", () => {
        expect(next("mysql:9.7.4")).toBe("9.7.4.1");
        expect(next("docker.io/library/mysql:8.4.9")).toBe("8.4.13");
        expect(next("mysql:8.4.13")).toBe("9.7.4.1");
        expect(nextDatabaseRelease(offered, "mysql:9.7.3")).toEqual({
            release: "9.7.4.1",
            image: `mysql:9.7.4.1@${digest}`,
        });
    });

    it("never offers an older release, nor a series whose data the offered one does not take over", () => {
        expect(next("mysql:9.7.4.1")).toBeUndefined();
        expect(next("mysql:9.7.10")).toBeUndefined();
        expect(next("mysql:8.0.36")).toBeUndefined();
        expect(next("mysql:26.7.1")).toBeUndefined();
    });

    it("offers nothing for an image that is not the template's, or whose tag does not say its release", () => {
        for (const image of ["mysql:8.4", "mysql:latest", `mysql@${digest}`, "acme/mysql:8.4.9", "mysql:8.4.9-oracle"])
            expect(next(image)).toBeUndefined();
        expect(next(null)).toBeUndefined();
    });

    it("gives each earlier release of the templates its update", () => {
        const from = (appType: string, image: string) => nextDatabaseRelease(templateOf(appType), image)?.release;
        const newest = (appType: string) => templateOf(appType).versions?.[0]?.release;
        expect(from("MARIADB", "mariadb:11.8.10")).toBe(newest("MARIADB"));
        expect(from("MONGODB", "mongo:9.0.4")).toBe(newest("MONGODB"));
        expect(from("MONGODB", "mongo:7.0.12")).toBeUndefined();
        expect(from("REDIS", "redis:8.10.2-alpine")).toBe(newest("REDIS"));
        expect(from("REDIS", "redis:8.10.2")).toBeUndefined();
        expect(from("CLICKHOUSE", "clickhouse/clickhouse-server:26.8.14.3")).toBe(newest("CLICKHOUSE"));
        expect(from("CLICKHOUSE", "clickhouse/clickhouse-server:25.8.2.1")).toBeUndefined();
    });
});
