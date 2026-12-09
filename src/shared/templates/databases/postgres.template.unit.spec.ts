import { databaseEngines, megabytes } from "@/shared/model/fastploy-file.model";
import { defaultPostgresMajor } from "@/shared/postgres/postgres-catalog";
import { getPostgresAppTemplate, postgresTemplateImage } from "./postgres.template";

describe("PostgreSQL template storage", () => {
    it("leaves room for retained WAL and database growth", () => {
        const template = getPostgresAppTemplate();
        const args: string[] = JSON.parse(template.appModel.containerArgs ?? "[]");
        const retainedWal = args
            .filter((argument) => /^(wal_keep_size|max_slot_wal_keep_size)=/.test(argument))
            .reduce((total, argument) => total + Number.parseInt(argument.split("=")[1], 10), 0);
        const dataVolume = template.appVolumes.find((volume) => volume.containerMountPath === "/var/lib/fp-postgres");
        expect(retainedWal).toBeGreaterThan(0);
        expect(dataVolume?.size).toBeGreaterThan(retainedWal + 1_024);
        expect(megabytes(databaseEngines.postgres.minimumVolume)).toBeGreaterThan(retainedWal + 1_024);
    });
});

describe("PostgreSQL template version", () => {
    it("runs the default major from Fastploy's catalog and preloads only what every database needs", () => {
        const template = getPostgresAppTemplate();
        const setting = (key: string) => template.inputSettings.find((input) => input.key === key)?.value;
        const args: string[] = JSON.parse(template.appModel.containerArgs ?? "[]");
        expect(setting("containerImageSource")).toBe(postgresTemplateImage);
        expect(setting("postgresMajor")).toBe(defaultPostgresMajor());
        expect(template.appModel.postgresMajor).toBe(defaultPostgresMajor());
        // The deploy adds the search paths and the preloads of the extensions the database enabled.
        expect(args.some((argument) => argument.startsWith("shared_preload_libraries="))).toBe(false);
        expect(template.appVolumes.map(({ containerMountPath }) => containerMountPath)).toContain(
            "/var/lib/fp-postgres",
        );
    });
});
