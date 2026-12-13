import type { AppTemplateContentModel, AppTemplateModel } from "@/shared/model/app-template.model";
import { defaultPostgresMajor, POSTGRES_MAJORS } from "@/shared/postgres/postgres-catalog";
import { allTemplates, databaseTemplates, templateOptions } from "@/shared/templates/all.templates";

/**
 * What every template must satisfy for its first deploy to work without questions. A new or changed template
 * that breaks one of these fails CI instead of a customer's first deploy.
 */
const PINNED_IMAGE = /^[a-z0-9]+([._/-][a-z0-9]+)*:[\w][\w.-]*@sha256:[a-f0-9]{64}$/;
const SECRET_NAME = /(PASSWORD|PASSWD|SECRET|TOKEN|_KEY)$/;
const DATABASE_PLACEHOLDER = /\{(databaseName|username|password|port|hostname)\}/;
const REFERENCE = /\$\{\{\s*([a-z][a-z0-9-]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const ARGUMENT_VARIABLE = /\$\(([A-Za-z_][A-Za-z0-9_]*)\)/g;
const SELF_OFFERS = ["URL", "PUBLIC_HOST", "HOST", "PORT"];
const DATABASE_PORTS: Record<string, number> = {
    POSTGRES: 5432,
    MYSQL: 3306,
    MARIADB: 3306,
    MONGODB: 27017,
    CLICKHOUSE: 8123,
    REDIS: 6379,
};

const contents = allTemplates.flatMap((template) =>
    template.templates.map(
        (content, index) => [`${template.name} › ${content.appModel.name}`, content, index] as const,
    ),
);

/** Every variable the App starts with: its own and those its inputs add. */
function variableNames(content: AppTemplateContentModel) {
    return [
        ...Object.keys(content.appModel.variables),
        ...content.inputSettings.filter(({ isEnvVar }) => isEnvVar).map(({ key }) => key),
    ];
}

function isGenerated(content: AppTemplateContentModel, name: string) {
    return content.inputSettings.some(
        (input) => input.key === name && input.isEnvVar && input.randomGeneratedIfEmpty && input.value === "",
    );
}

describe("every template", () => {
    it.each(allTemplates.map((template) => [template.name, template] as const))(
        "%s is described and needs no questions",
        (_name, template: AppTemplateModel) => {
            expect(template.description.trim()).not.toBe("");
            for (const content of template.templates)
                for (const input of content.inputSettings)
                    expect(input.randomGeneratedIfEmpty || !!input.value, `${input.key} needs a value`).toBe(true);
        },
    );

    it.each(contents)("%s runs an image pinned by tag and digest", (_name, content) => {
        const images = content.inputSettings.filter(({ key }) => key === "containerImageSource");
        expect(images).toHaveLength(1);
        expect(images[0].value).toMatch(PINNED_IMAGE);
        expect(content.appModel.sourceType).toBe("CONTAINER");
    });

    it.each(contents)("%s only sets App fields and variables its inputs name", (_name, content) => {
        for (const input of content.inputSettings.filter(({ isEnvVar }) => !isEnvVar))
            expect(Object.hasOwn(content.appModel, input.key), `${input.key} is no App field`).toBe(true);
        const names = variableNames(content);
        expect(new Set(names).size).toBe(names.length);
    });

    it.each(contents)(
        "%s generates its credentials instead of shipping them, and no local address",
        (_name, content) => {
            for (const [name, value] of Object.entries(content.appModel.variables))
                if (SECRET_NAME.test(name))
                    expect(DATABASE_PLACEHOLDER.test(value) || value.includes("${{"), `${name} is hard-coded`).toBe(
                        true,
                    );
            for (const input of content.inputSettings.filter(({ isEnvVar, key }) => isEnvVar && SECRET_NAME.test(key)))
                expect(isGenerated(content, input.key), `${input.key} is not generated`).toBe(true);
            if (content.appModel.appType !== "APP")
                expect(
                    variableNames(content).some((name) => name.endsWith("PASSWORD") && isGenerated(content, name)),
                ).toBe(true);
            for (const value of Object.values(content.appModel.variables))
                expect(value).not.toMatch(/localhost|127\.0\.0\.1/);
        },
    );

    it.each(contents)("%s passes its container only variables it has", (_name, content) => {
        const names = variableNames(content);
        const argumentsText = `${content.appModel.containerCommand ?? ""} ${content.appModel.containerArgs ?? ""}`;
        for (const [, name] of argumentsText.matchAll(ARGUMENT_VARIABLE)) expect(names).toContain(name);
        if (content.appModel.containerArgs)
            expect(() => JSON.parse(content.appModel.containerArgs ?? "")).not.toThrow();
    });

    it.each(contents)(
        "%s references only its own address, and database placeholders only after a database",
        (_name, content, index) => {
            const template = allTemplates.find(({ templates }) => templates.includes(content));
            const afterDatabase = template?.templates
                .slice(0, index)
                .some(({ appModel }) => appModel.appType !== "APP");
            for (const value of Object.values(content.appModel.variables)) {
                for (const [, service, offered] of value.matchAll(REFERENCE)) {
                    expect(service).toBe("self");
                    expect(SELF_OFFERS).toContain(offered);
                }
                if (DATABASE_PLACEHOLDER.test(value)) expect(afterDatabase).toBe(true);
            }
        },
    );

    it.each(contents)("%s listens on distinct ports, one for a web App", (_name, content) => {
        const ports = content.appPorts.map(({ port }) => port);
        expect(ports.length).toBeGreaterThan(0);
        expect(new Set(ports).size).toBe(ports.length);
        for (const port of ports) expect(port >= 1 && port <= 65_535).toBe(true);
        // A Hostname goes to an App's lowest port, so a web App declares only the one it serves.
        if (content.appModel.appType === "APP") expect(ports).toHaveLength(1);
        else expect(ports).toContain(DATABASE_PORTS[content.appModel.appType]);
    });

    it.each(contents)("%s mounts Volumes and files at distinct absolute paths", (_name, content) => {
        const paths = [...content.appVolumes, ...content.appFileMounts].map(
            ({ containerMountPath }) => containerMountPath,
        );
        for (const path of paths) expect(path).toMatch(/^\/[^\s]*[^/]$/);
        expect(new Set(paths).size).toBe(paths.length);
        for (const volume of content.appVolumes) expect(volume.size).toBeGreaterThan(0);
        if (content.appModel.appType !== "APP") expect(content.appVolumes.length).toBeGreaterThan(0);
    });

    it.each(contents)("%s checks its health within its period", (_name, content) => {
        const { healthCheckPeriodSeconds, healthCheckTimeoutSeconds, healthCheckFailureThreshold } = content.appModel;
        expect(healthCheckTimeoutSeconds).toBeGreaterThan(0);
        expect(healthCheckTimeoutSeconds).toBeLessThan(healthCheckPeriodSeconds);
        expect(healthCheckFailureThreshold).toBeGreaterThan(0);
    });
});

describe("the template catalog", () => {
    it("adds each database as one App of its engine", () => {
        for (const template of databaseTemplates) {
            expect(template.templates).toHaveLength(1);
            expect(template.templates[0].appModel.appType).not.toBe("APP");
        }
    });

    it("offers every engine Fastploy connects to as a database", () => {
        expect(databaseTemplates.map(({ templates }) => templates[0].appModel.appType).sort()).toEqual(
            Object.keys(DATABASE_PORTS).sort(),
        );
    });

    it("lists every template for the New menu, without its settings or images", () => {
        expect(templateOptions.map(({ name }) => name)).toEqual(allTemplates.map(({ name }) => name));
        expect(templateOptions.find(({ name }) => name === "ClickHouse")).toEqual({
            name: "ClickHouse",
            description: "Column-oriented database for analytics",
            iconName: "clickhouse.svg",
            versions: [{ value: "26.8", label: "ClickHouse 26.8", release: "26.8.34.13", recommended: true }],
            size: { cpuReservation: 500, memoryReservation: 1_024, volumeSize: 2_048 },
            minimumVolumeSize: 1_024,
        });
        expect(JSON.stringify(templateOptions)).not.toContain("sha256");
    });

    it("offers PostgreSQL's majors and two long-term support series of MySQL and MariaDB, the recommended first", () => {
        const versions = Object.fromEntries(
            templateOptions.map(({ name, versions }) => [name, versions.map(({ label }) => label)]),
        );
        const recommended = defaultPostgresMajor();
        expect(versions).toEqual({
            PostgreSQL: [
                `PostgreSQL ${recommended}`,
                ...POSTGRES_MAJORS.filter((major) => major !== recommended).map((major) => `PostgreSQL ${major}`),
            ],
            MongoDB: ["MongoDB 9.0"],
            MariaDB: ["MariaDB 12.3", "MariaDB 11.8"],
            MySQL: ["MySQL 9.7", "MySQL 8.4"],
            ClickHouse: ["ClickHouse 26.8"],
            Redis: ["Redis 8.10"],
        });
        for (const option of templateOptions)
            expect(option.versions.map(({ recommended }) => recommended)).toEqual(
                option.versions.map((_version, index) => index === 0),
            );
    });

    it.each(databaseTemplates.filter(({ versions }) => versions).map((template) => [template.name, template] as const))(
        "%s runs its recommended version's image, and pins every version's by tag and digest",
        (_name, template) => {
            const versions = template.versions ?? [];
            const image = template.templates[0].inputSettings.find(({ key }) => key === "containerImageSource");
            expect(image?.value).toBe(versions[0]?.image);
            for (const { release, image: pinned } of versions) {
                expect(pinned).toMatch(PINNED_IMAGE);
                expect(pinned).toContain(`:${release}`);
            }
        },
    );

    it("sizes every database for its first run: a reservation, its usual Volume and its engine's smallest", () => {
        for (const option of templateOptions) {
            expect(option.size.cpuReservation, option.name).toBeGreaterThan(0);
            expect(option.size.memoryReservation, option.name).toBeGreaterThan(0);
            expect(option.size.volumeSize, option.name).toBeGreaterThanOrEqual(option.minimumVolumeSize);
        }
        expect(templateOptions.find(({ name }) => name === "PostgreSQL")?.minimumVolumeSize).toBe(4 * 1_024);
    });
});

describe("database Volumes", () => {
    it("start every database with room for its own logs beside the data, PostgreSQL with room for its WAL", () => {
        const sizes = Object.fromEntries(
            databaseTemplates.map(({ templates: [{ appModel, appVolumes }] }) => [
                appModel.appType,
                appVolumes[0].size,
            ]),
        );
        expect(sizes).toEqual({
            POSTGRES: 10 * 1024,
            MONGODB: 2048,
            MARIADB: 2048,
            MYSQL: 2048,
            CLICKHOUSE: 2048,
            REDIS: 2048,
        });
    });
});
