import { defaultPostgresMajor } from "@/shared/postgres/postgres-catalog";
import { commandWords } from "@/shared/utils/command-words.utils";
import { getPostgresAppTemplate, postgreAppTemplate, postgresTemplateImage } from "./postgres.template";

describe("PostgreSQL template storage", () => {
    it("keeps little WAL in the small Volume a database starts with", () => {
        const template = getPostgresAppTemplate();
        const args = commandWords(template.appModel.startCommand ?? "");
        const alwaysKept = args.find((argument) => argument.startsWith("wal_keep_size="));
        const dataVolume = template.appVolumes.find((volume) => volume.containerMountPath === "/var/lib/fp-postgres");
        expect(alwaysKept).toBe("wal_keep_size=128MB");
        expect(dataVolume?.size).toBe(2 * 1_024);
        expect(postgreAppTemplate.minimumVolumeSize).toBe(2 * 1_024);
    });
});

describe("PostgreSQL template version", () => {
    it("runs the default major from Fastploy's catalog and preloads only what every database needs", () => {
        const template = getPostgresAppTemplate();
        const setting = (key: string) => template.inputSettings.find((input) => input.key === key)?.value;
        const args = commandWords(template.appModel.startCommand ?? "");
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
