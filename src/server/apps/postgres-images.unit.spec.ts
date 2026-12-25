import { readFileSync } from "node:fs";
import { POSTGRES_MAJORS, POSTGRES_VERSIONS } from "@/shared/postgres/postgres-catalog";
import catalog from "@/shared/postgres/postgres-extensions.json";
import {
    isManagedPostgresImage,
    parsePostgresImages,
    postgresBaseImage,
    postgresCopySource,
    postgresExtensionImage,
    postgresImages,
    postgresImagesRevision,
    postgresRegistryCopy,
} from "./postgres-images";

const digest = (fill: string) => `sha256:${fill.repeat(64)}`;

describe("the release's PostgreSQL images", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("reads each base and extension image by its major", () => {
        const images = parsePostgresImages(
            ` 18=ghcr.io/fastploy/postgres@${digest("a")}, 18/pg_cron=ghcr.io/fastploy/postgres@${digest("b")} `,
        );
        expect([...images]).toEqual([
            ["18", `ghcr.io/fastploy/postgres@${digest("a")}`],
            ["18/pg_cron", `ghcr.io/fastploy/postgres@${digest("b")}`],
        ]);
    });

    it.each([
        "18=ghcr.io/fastploy/postgres:18",
        `vector=ghcr.io/fastploy/postgres@${digest("a")}`,
        `18/Vector=ghcr.io/fastploy/postgres@${digest("a")}`,
    ])("refuses %s, which no Server could run as written", (value) => {
        expect(() => parsePostgresImages(value)).toThrow("is not <major>=");
    });

    it("tags a base with its patch release for backups, and refuses what the release lacks", () => {
        vi.stubEnv("FP_POSTGRES_IMAGES", `18=ghcr.io/fastploy/postgres:18-0.9.0@${digest("a")}`);
        expect(postgresBaseImage(18)).toMatch(new RegExp(`^ghcr\\.io/fastploy/postgres:18\\.\\d+@${digest("a")}$`));
        expect(isManagedPostgresImage(postgresBaseImage(18))).toBe(true);
        expect(() => postgresBaseImage(17)).toThrow("Fastploy does not run PostgreSQL 17.");
        expect(() => postgresExtensionImage(18, "vector")).toThrow("This release has no PostgreSQL image 18/vector.");
        vi.stubEnv("FP_POSTGRES_IMAGES", "");
        expect(() => postgresBaseImage(18)).toThrow("FP_POSTGRES_IMAGES");
    });

    it("names each image's copy in the Compute's registry, with the same tag and digest", () => {
        expect(postgresRegistryCopy(`ghcr.io/fastploy/postgres:18.7@${digest("a")}`)).toBe(
            `registry.fastploy.internal/fastploy/postgres:18.7@${digest("a")}`,
        );
        expect(postgresRegistryCopy(`ghcr.io/fastploy/postgres@${digest("b")}`)).toBe(
            `registry.fastploy.internal/fastploy/postgres@${digest("b")}`,
        );
        expect(postgresRegistryCopy(`registry.fastploy.internal/fastploy/postgres:18-vector@${digest("c")}`)).toBe(
            `registry.fastploy.internal/fastploy/postgres:18-vector@${digest("c")}`,
        );
        expect(() => postgresRegistryCopy("ghcr.io/fastploy/postgres:18.7")).toThrow("is not pinned to a digest");
    });

    it("copies the release's set once per revision, each image once", () => {
        vi.stubEnv(
            "FP_POSTGRES_IMAGES",
            `19=ghcr.io/fastploy/postgres@${digest("b")},18=ghcr.io/fastploy/postgres@${digest("a")},18/vector=ghcr.io/fastploy/postgres@${digest("a")}`,
        );
        expect(postgresImages()).toEqual([
            `ghcr.io/fastploy/postgres@${digest("a")}`,
            `ghcr.io/fastploy/postgres@${digest("b")}`,
        ]);
        const revision = postgresImagesRevision();
        vi.stubEnv(
            "FP_POSTGRES_IMAGES",
            `18=ghcr.io/fastploy/postgres@${digest("a")},19=ghcr.io/fastploy/postgres@${digest("b")}`,
        );
        expect(postgresImagesRevision()).toBe(revision);
        vi.stubEnv("FP_POSTGRES_IMAGES", `18=ghcr.io/fastploy/postgres@${digest("c")}`);
        expect(postgresImagesRevision()).not.toBe(revision);
    });

    it("finds where a copy came from, also in a registry on a port", () => {
        vi.stubEnv("FP_POSTGRES_IMAGES", `18=localhost:5000/fastploy/postgres:18@${digest("c")}`);
        const image = `localhost:5000/fastploy/postgres:18.6@${digest("a")}`;
        expect(postgresCopySource(postgresRegistryCopy(image), 18)).toBe(image);
    });

    it("tells Fastploy's bases from other PostgreSQL images", () => {
        expect(isManagedPostgresImage(`ghcr.io/fastploy/postgres:18.6@${digest("c")}`)).toBe(true);
        expect(isManagedPostgresImage(`postgres:18.6@${digest("c")}`)).toBe(false);
        expect(isManagedPostgresImage("ghcr.io/fastploy/postgres:18.6")).toBe(false);
        expect(isManagedPostgresImage(null)).toBe(false);
    });
});

const bake = readFileSync("docker-bake.hcl", "utf8");
const bakeDefault = (name: string) =>
    new RegExp(String.raw`variable "${name}" \{[^]*?default = (\[[^]*?\])\n\}`).exec(bake)?.[1] ?? "";

describe("the PostgreSQL images the release builds", () => {
    it("runs each major on the patch release its base image builds from", () => {
        for (const { major, version } of POSTGRES_VERSIONS) {
            const dockerfile = readFileSync(`infra/app-postgres/${major}/Dockerfile`, "utf8");
            expect(dockerfile).toMatch(
                new RegExp(`^FROM postgres:${version.replace(".", "\\.")}-trixie@sha256:[a-f0-9]{64}$`, "m"),
            );
        }
    });

    it("builds the same majors and extensions in docker-bake.hcl", () => {
        expect(JSON.parse(bakeDefault("POSTGRES_MAJORS"))).toEqual(POSTGRES_MAJORS.map(String));
        const baked = [
            ...bakeDefault("POSTGRES_EXTENSIONS").matchAll(
                /\{ name = "([^"]+)", packages = \[([^\]]*)\], requires = \[([^\]]*)\] \}/g,
            ),
        ];
        const list = (items: string) => (items ? items.split(",").map((item) => item.trim().replaceAll('"', "")) : []);
        expect(
            baked.map(([, name, packages, requires]) => ({ name, packages: list(packages), requires: list(requires) })),
        ).toEqual(catalog.extensions.map(({ name, packages, requires }) => ({ name, packages, requires })));
    });
});
