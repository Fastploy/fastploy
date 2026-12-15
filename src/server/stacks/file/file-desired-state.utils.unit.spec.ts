import type { FastployService } from "@/shared/model/fastploy-file.model";
import { desiredServices, FileServiceError, type FileSourceContext } from "./file-desired-state.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");
const github: FileSourceContext = {
    github: {
        githubAppInstallationId: "installation",
        githubRepositoryId: "42",
        githubRepositoryOwner: "acme",
        githubRepositoryName: "shop",
        gitBranch: "main",
    },
    vaultLinked: false,
    registries: [
        { id: "ghcr-acme", name: "GHCR acme", registryHost: "ghcr.io/acme" },
        { id: "hub", name: "Docker Hub", registryHost: "docker.io" },
    ],
};
const one = (service: FastployService, context = github, name = "web") =>
    desiredServices({ [name]: service, db: { database: "postgres" } }, context)[0];

describe("desiredServices", () => {
    it("builds a service from the linked repository with only the keys it mentions", () => {
        const web = one({ port: 3000 });
        expect(web).toMatchObject({
            name: "web",
            appType: "APP",
            ports: [{ port: 3000, protocol: "TCP" }],
            generatedDomain: "assign",
            env: {},
            secrets: [],
            dependsOn: [],
        });
        expect(web.settings).toEqual({
            dockerBuildTarget: null,
            dockerBuildContext: null,
            rootDirectory: null,
            containerRegistryUsername: null,
            containerRegistryConnectionId: null,
            githubAppInstallationId: "installation",
            githubRepositoryId: "42",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
            gitBranch: "main",
            sourceType: "GITHUB",
            gitUrl: "https://github.com/acme/shop.git",
            containerImageSource: null,
            buildMethod: "AUTOMATIC",
            dockerfilePath: "./Dockerfile",
        });
        expect(web.domains).toBeUndefined();
        expect(web.volumes).toBeUndefined();
    });

    it("maps build settings, images, commands, scale, resources and health checks to App columns", () => {
        expect(
            one({
                build: {
                    method: "dockerfile",
                    dockerfile: "docker/prod.Dockerfile",
                    root: "api",
                    context: ".",
                    target: "prod",
                    args: { A: "1" },
                },
            }).settings,
        ).toMatchObject({
            buildMethod: "DOCKERFILE",
            dockerfilePath: "api/docker/prod.Dockerfile",
            rootDirectory: null,
            dockerBuildContext: "api",
            dockerBuildTarget: "prod",
            dockerBuildArgs: '{"A":"1"}',
        });
        expect(one({ build: { method: "dockerfile", root: "api" } }).settings).toMatchObject({
            dockerfilePath: "api/Dockerfile",
            dockerBuildContext: null,
        });
        expect(one({ build: { method: "dockerfile" } }).settings).not.toHaveProperty("dockerBuildArgs");
        expect(one({ build: { args: {} } }).settings.dockerBuildArgs).toBe("{}");
        expect(one({ image: "nginx:1" }).settings).not.toHaveProperty("dockerBuildArgs");
        expect(
            one({ build: { env: ["SENTRY_AUTH_TOKEN", "NEXT_PUBLIC_API_URL", "NPM_TOKEN", "NPM_TOKEN"] } }).settings
                .buildVariableNames,
        ).toEqual(["NPM_TOKEN", "SENTRY_AUTH_TOKEN"]);
        expect(one({ build: { env: [] } }).settings.buildVariableNames).toEqual([]);
        expect(one({ build: { method: "dockerfile" } }).settings).not.toHaveProperty("buildVariableNames");
        expect(one({ build: { method: "dockerfile", dockerfile: "api/Dockerfile" } }).settings).toMatchObject({
            dockerfilePath: "api/Dockerfile",
            rootDirectory: null,
        });
        expect(one({ build: { method: "railpack", root: "web" } }).settings).toMatchObject({
            rootDirectory: "web",
            dockerfilePath: "./Dockerfile",
        });
        expect(one({ image: "nginx:1", command: ["sh", "-c", "run"], args: ["--x"] }).settings).toMatchObject({
            sourceType: "CONTAINER",
            containerImageSource: "nginx:1",
            gitUrl: null,
            entrypoint: "sh -c run",
            startCommand: "--x",
        });
        expect(one({ image: "a", command: "yarn worker" }).settings).toMatchObject({
            entrypoint: "yarn worker",
            startCommand: null,
        });
        expect(one({ image: "a", args: ["serve", "a b"] }).settings).toMatchObject({
            entrypoint: null,
            startCommand: 'serve "a b"',
        });
        expect(one({ image: "a" }).settings).not.toHaveProperty("startCommand");
        expect(one({ image: "a" }).settings).not.toHaveProperty("entrypoint");
        expect(one({ autoscale: { min: 2, max: 5 } }).settings).toMatchObject({
            replicas: 2,
            autoscalingEnabled: true,
            autoscalingMinReplicas: 2,
            autoscalingMaxReplicas: 5,
            autoscalingCpuUtilization: 70,
        });
        expect(one({ replicas: 3 }).settings).toMatchObject({ replicas: 3, autoscalingEnabled: false });
        expect(one({ resources: { cpu: 0.5, memory: "1GB", memoryLimit: "1536MB" } }).settings).toMatchObject({
            cpuReservation: 500,
            memoryReservation: 1_024,
            cpuLimit: null,
            memoryLimit: 1_536,
        });
        expect(one({ port: 8080, healthcheck: { path: "/up", interval: 30 } }).settings).toMatchObject({
            healthChechHttpGetPath: "/up",
            healthCheckHttpPort: 8080,
            healthCheckTcpPort: null,
            healthCheckCommand: null,
            healthCheckPeriodSeconds: 30,
            healthCheckTimeoutSeconds: 5,
        });
        expect(one({ healthcheck: { command: ["pg_isready"] } }).settings).toMatchObject({
            healthChechHttpGetPath: null,
            healthCheckHttpPort: null,
            healthCheckCommand: '["pg_isready"]',
        });
        expect(one({ healthcheck: { path: "/" } }).settings.healthCheckHttpPort).toBe(80);
        expect(one({ predeploy: "migrate" }).settings).toMatchObject({
            preDeployCommand: "migrate",
            preDeployBackup: false,
        });
        expect(one({ predeploy: { command: "migrate", backup: true } }).settings).toMatchObject({
            preDeployCommand: "migrate",
            preDeployBackup: true,
        });
        expect(one({ predeploy: { command: "migrate" } }).settings.preDeployBackup).toBe(false);
    });

    it("maps domains, UDP ports, Volumes, cron jobs and backups, and wants a public address only when it can have one", () => {
        const web = one({
            ports: [3000, { port: 53, protocol: "udp" }],
            domains: ["Shop.Example.com", "shop.example.com/api/"],
            volumes: [{ path: "/data", size: "2GB", shared: true }],
            cronJobs: { nightly: { schedule: "0 6 * * *", command: "report" } },
        });
        expect(web.ports).toEqual([
            { port: 3000, protocol: "TCP" },
            { port: 53, protocol: "UDP" },
        ]);
        expect(web.domains).toEqual([
            { hostname: "shop.example.com", pathPrefix: "/", port: 3000 },
            { hostname: "shop.example.com", pathPrefix: "/api", port: 3000 },
        ]);
        expect(web.generatedDomain).toBeUndefined();
        expect(web.volumes).toEqual([{ containerMountPath: "/data", size: 2_048, sharedAccess: true }]);
        expect(web.cronJobs).toEqual([
            { name: "nightly", schedule: "0 6 * * *", command: "report", timeoutMinutes: 60, enabled: true },
        ]);
        expect(one({ port: 1, public: false }).generatedDomain).toBe("remove");
        expect(one({ ports: [{ port: 53, protocol: "udp" }, 3000] }).generatedDomain).toBe("assign");
        expect(one({ ports: [{ port: 53, protocol: "udp" }] }).generatedDomain).toBeUndefined();
        expect(one({}).generatedDomain).toBeUndefined();

        const db = desiredServices(
            { db: { database: "postgres@18", volume: "20GB", backup: { schedule: "0 3 * * *", keep: { days: 7 } } } },
            github,
        )[0];
        expect(db).toMatchObject({ appType: "POSTGRES", engine: "postgres", dataVolumeSize: 20_480, settings: {} });
        expect(db.backup).toEqual({ schedule: "0 3 * * *", retentionDays: 7 });
        const pooled = (pooler: boolean | { size: number }) =>
            desiredServices(
                { db: { database: "postgres", pooler, extensions: ["vector", "postgis", "vector"] } },
                github,
            )[0];
        expect(pooled(true)).toMatchObject({
            settings: { connectionPooling: true, connectionPoolSize: 20 },
            extensions: ["postgis", "vector"],
        });
        expect(pooled({ size: 35 }).settings).toEqual({ connectionPooling: true, connectionPoolSize: 35 });
        expect(pooled(false).settings).toEqual({ connectionPooling: false });
        expect(db.extensions).toBeUndefined();
        expect(db.publicAccess).toBeUndefined();
        expect(desiredServices({ c: { database: "redis", public: true } }, github)[0].publicAccess).toBe(true);
        const versionOf = (database: string) => desiredServices({ c: { database } }, github)[0].version;
        expect(versionOf("mysql@8.4.13")).toBe("8.4");
        expect(versionOf("mysql@9")).toBe("9.7");
        expect(versionOf("postgres@19")).toBe("19");
        expect(versionOf("mariadb")).toBeUndefined();
        expect(desiredServices({ c: { database: "mysql", public: false } }, github)[0]).toMatchObject({
            publicAccess: false,
            generatedDomain: undefined,
        });
        expect(
            desiredServices({ c: { database: "redis", backup: { schedule: "* * * * *", keep: 3 } } }, github)[0].backup,
        ).toEqual({
            schedule: "* * * * *",
            retentionCount: 3,
        });
    });

    it("backs Production databases up daily by default, to the named storage or Fastploy Backups", () => {
        const production = { ...github, backups: { defaultStorage: "Fastploy Backups", byDefault: true } };
        const backupOf = (service: object, context: typeof github = production) =>
            desiredServices({ c: service as never }, context)[0].backup;
        expect(backupOf({ database: "postgres" })).toEqual({
            schedule: "0 3 * * *",
            retentionCount: 7,
            defaultStorage: "Fastploy Backups",
            byDefault: true,
        });
        expect(backupOf({ database: "postgres", backup: false })).toBe(false);
        expect(backupOf({ database: "postgres", backup: { schedule: "0 1 * * *", keep: 3, storage: "r2" } })).toEqual({
            schedule: "0 1 * * *",
            retentionCount: 3,
            storage: "r2",
        });
        expect(backupOf({ image: "nginx" })).toBeUndefined();
        expect(backupOf({ database: "redis" })).toBeUndefined();
        for (const database of ["mysql", "mariadb", "mongodb"])
            expect(backupOf({ database })).toMatchObject({ schedule: "0 3 * * *" });
        expect(backupOf({ database: "postgres" }, { ...github, backups: { byDefault: false } })).toBeUndefined();
    });

    it("manages protection only when the file sets it, with the password's secret by name", () => {
        expect(one({ port: 3000 }).settings).not.toHaveProperty("protection");
        expect(one({ port: 3000 }).passwordProtection).toBeUndefined();
        expect(one({ port: 3000, protection: "team" }).settings.protection).toBe("TEAM");
        expect(one({ port: 3000, protection: "none" }).settings.protection).toBe("NONE");
        expect(one({ port: 3000, protection: false }).settings.protection).toBe("NONE");
        const password = one({
            port: 3000,
            secrets: ["PREVIEW_PASSWORD"],
            protection: { password: { username: "preview", secret: "PREVIEW_PASSWORD" } },
        });
        expect(password.settings.protection).toBe("PASSWORD");
        expect(password.passwordProtection).toEqual({ username: "preview", secret: "PREVIEW_PASSWORD" });
        expect(password.secrets).toEqual(["PREVIEW_PASSWORD"]);
    });

    it("orders services after those their variables reference, and selects Vault keys when linked", () => {
        const services = desiredServices(
            {
                web: {
                    env: { URL: ref("db.DATABASE_URL"), SELF: ref("web.HOST"), OUT: ref("dashboard.URL") },
                    depends_on: ["db"],
                    secrets: ["B", "A"],
                },
                db: { database: "postgres" },
            },
            { ...github, vaultLinked: true },
        );
        expect(services[0].dependsOn).toEqual(["db"]);
        expect(services[0].settings).toMatchObject({ vaultSelection: "SELECTED", vaultKeys: ["A", "B"] });
        expect(services[0].secrets).toEqual(["B", "A"]);
    });

    it("pulls an image with the Registry connection the file names, or leaves it to the best match", () => {
        const named = one({ image: "ghcr.io/acme/web:1.2", registry: "GHCR acme" });
        const matched = one({ image: "ghcr.io/acme/web:1.2" });

        expect(named.registry).toBe("GHCR acme");
        expect(named.settings).toMatchObject({
            containerRegistryConnectionId: "ghcr-acme",
            containerRegistryUsername: null,
        });
        expect(matched.registry).toBeUndefined();
        expect(matched.settings.containerRegistryConnectionId).toBeNull();
    });

    it("refuses a registry that does not exist or does not cover the image", () => {
        expect(() => one({ image: "ghcr.io/acme/web", registry: "Quay" })).toThrow(
            "web names Registry connection Quay, which does not exist. Choose one of: GHCR acme, Docker Hub.",
        );
        expect(() => one({ image: "ghcr.io/other/web", registry: "GHCR acme" })).toThrow(
            "web runs ghcr.io/other/web, but Registry connection GHCR acme is for ghcr.io/acme.",
        );
        expect(() => one({ image: "nginx", registry: "Hub" }, { ...github, registries: [] })).toThrow(
            "Choose one of: none yet.",
        );
    });

    it("refuses a service that builds from source without a repository, and App domains without a TCP port", () => {
        expect(() => one({ port: 1 }, { github: null, vaultLinked: false, registries: [] })).toThrow(
            new FileServiceError("web", "builds from source, but no GitHub repository is linked."),
        );
        expect(() => one({ image: "a", ports: [{ port: 53, protocol: "udp" }], domains: ["a.example.com"] })).toThrow(
            "web has domains but no TCP port to send them to.",
        );
    });
});

describe("traffic", () => {
    it("sets every traffic setting at once, a key it leaves out being off, and leaves them alone without it", () => {
        expect(one({ port: 3000 }).settings).not.toHaveProperty("rateLimit");
        expect(one({ port: 3000, traffic: { rateLimit: "strict" } }).settings).toMatchObject({
            rateLimit: "STRICT",
            rateLimitAverage: null,
            rateLimitPeriod: "SECOND",
            rateLimitBurst: null,
            rateLimitConcurrent: null,
            allowedAddresses: [],
            securityHeaders: false,
        });
        expect(
            one({
                port: 3000,
                traffic: { rateLimit: { average: 60, per: "minute", burst: 10, concurrent: 2 }, allow: ["10.0.0.1"] },
            }).settings,
        ).toMatchObject({
            rateLimit: "CUSTOM",
            rateLimitAverage: 60,
            rateLimitPeriod: "MINUTE",
            rateLimitBurst: 10,
            rateLimitConcurrent: 2,
            allowedAddresses: ["10.0.0.1"],
        });
        expect(one({ port: 3000, traffic: { rateLimit: false, securityHeaders: true } }).settings).toMatchObject({
            rateLimit: "OFF",
            securityHeaders: true,
        });
    });

    it("gives a database only its allowed addresses", () => {
        const [, db] = desiredServices(
            { web: { port: 3000 }, db: { database: "postgres", traffic: { allow: ["203.0.113.7"] } } },
            github,
        );
        expect(db.settings).toEqual({ allowedAddresses: ["203.0.113.7"] });
    });
});
