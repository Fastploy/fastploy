import { databaseTemplates } from "@/shared/templates/all.templates";
import { backupVersionOf, dataPathOf, moveTo, versionsOf } from "./database-version-plan.utils";
import { postgresBaseImage } from "./postgres-images";

const fastployImage = "ghcr.io/fastploy/postgres:18.7@sha256:18";
vi.mock("./postgres-images", () => ({
    isManagedPostgresImage: (image: string) => image.startsWith("ghcr.io/fastploy/"),
    postgresBaseImage: vi.fn((major: number) => `ghcr.io/fastploy/postgres:${major}.0@sha256:${major}`),
}));

const database = (appType: string, containerImageSource: string | null, postgresMajor: number | null = null) => ({
    appType,
    containerImageSource,
    postgresMajor,
});
const newest = (appType: string) =>
    databaseTemplates.find(({ templates }) => templates[0]?.appModel.appType === appType)?.versions?.[0];

it("moves PostgreSQL by its major, on Fastploy's own image and only to one whose image the release has", () => {
    expect(versionsOf(database("POSTGRES", fastployImage, 18))).toMatchObject({
        version: "18",
        image: null,
        next: { version: "19", image: null },
        newest: false,
    });
    expect(versionsOf(database("POSTGRES", "postgres:18", 18))?.next).toBeUndefined();
    expect(versionsOf(database("POSTGRES", fastployImage, null))).toBeUndefined();
    expect(versionsOf(database("POSTGRES", fastployImage, 19))).toMatchObject({ next: undefined, newest: true });
    vi.mocked(postgresBaseImage).mockImplementationOnce(() => {
        throw new Error("no image");
    });
    expect(versionsOf(database("POSTGRES", fastployImage, 18))?.next).toBeUndefined();
});

it("moves any other engine by its image's release", () => {
    const mysql = newest("MYSQL");
    expect(versionsOf(database("MYSQL", "mysql:9.7.4"))).toEqual({
        version: "9.7.4",
        image: "mysql:9.7.4",
        release: "9.7.4",
        next: { version: mysql?.release, release: mysql?.release, image: mysql?.image },
        newest: false,
    });
    expect(versionsOf(database("MYSQL", mysql?.image ?? null))).toMatchObject({ next: undefined, newest: true });
    expect(versionsOf(database("MYSQL", "mysql:latest"))).toBeUndefined();
    expect(versionsOf(database("APP", "nginx:1.29.1"))).toBeUndefined();
});

it("refuses every move but the one offered, saying why", () => {
    const to = newest("REDIS");
    expect(moveTo(database("REDIS", "redis:8.10.2-alpine"), to?.release ?? "")).toMatchObject({
        from: { version: "8.10.2" },
        to: { image: to?.image },
    });
    expect(() => moveTo(database("REDIS", "redis:8.10.2-alpine"), "8.10.3")).toThrow(
        `This database upgrades to Redis ${to?.release} next.`,
    );
    expect(() => moveTo(database("REDIS", to?.image ?? null), "9.0.0")).toThrow("is the newest version Fastploy runs");
    expect(() => moveTo(database("REDIS", "acme/redis:8.10.2"), "8.12.2")).toThrow(
        "Fastploy has no Redis version to move this database's image to in place.",
    );
});

it("knows where each engine keeps its data and which version its Backup schedules name", () => {
    expect(dataPathOf("POSTGRES", {})).toBe("/var/lib/fp-postgres/data");
    expect(dataPathOf("POSTGRES", { PGDATA: "/pg" })).toBe("/pg");
    expect(dataPathOf("MONGODB", {})).toBe("/data/db");
    expect(backupVersionOf("MYSQL", { version: "9.7.4.1", image: "mysql:9.7.4.1" })).toBe("9.7");
    expect(backupVersionOf("POSTGRES", { version: "19", image: null })).toBe("19.0");
    expect(backupVersionOf("REDIS", { version: "8.12.2", image: "redis:8.12.2-alpine" })).toBeUndefined();
});
