import { parseDocument } from "yaml";
import type { FastployService } from "@/shared/model/fastploy-file.model";
import { overrideValues, patchFile, patchLines, proposalTitle, removePatches, writePatches } from "./file-patch.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

const text = `# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json
version: 1
services:
  web:
    port: 3000 # the app listens here
    replicas: 2 # two for now
    resources: { cpu: 0.5 }
    env:
      MODE: production
      DATABASE_URL: ${ref("db.DATABASE_URL")}
    domains: [shop.example.com]

  # The database keeps its data on a Volume.
  db:
    database: postgres
    extensions: [vector, postgis]
`;

const web = { service: "web", slug: "production", shared: false };

describe("patchFile", () => {
    it("replaces a value and keeps every comment, blank line and untouched key", () => {
        const patched = patchFile(text, [
            { service: "web", key: "replicas", path: ["services", "web", "replicas"], value: 3 },
        ]);
        expect(patched).toBe(text.replace("replicas: 2 # two for now", "replicas: 3 # two for now"));
    });

    it("adds keys, replaces maps, and removes keys with the maps they leave empty", () => {
        const patched = patchFile(text, [
            { service: "web", key: "cpuLimit", path: ["services", "web", "healthcheck"], value: { path: "/health" } },
            {
                service: "web",
                key: "resources",
                path: ["services", "web", "resources"],
                value: { cpu: 1, memory: "1GB" },
            },
            { service: "web", key: "MODE", path: ["services", "web", "env", "MODE"] },
            { service: "web", key: "DATABASE_URL", path: ["services", "web", "env", "DATABASE_URL"] },
            { service: "db", key: "extensions", path: ["services", "db", "extensions"] },
        ]);
        const file = parseDocument(patched).toJS();
        expect(file.services.web).toEqual({
            port: 3000,
            replicas: 2,
            resources: { cpu: 1, memory: "1GB" },
            domains: ["shop.example.com"],
            healthcheck: { path: "/health" },
        });
        expect(file.services.db).toEqual({ database: "postgres" });
        expect(patched).toContain("# The database keeps its data on a Volume.");
        expect(patched).toContain("port: 3000 # the app listens here");
    });

    it("writes only the lines a patch changes, leaving the style of every other line as it was", () => {
        const patched = patchFile(text, [
            {
                service: "web",
                key: "healthcheck",
                path: ["services", "web", "healthcheck"],
                value: { path: "/health" },
            },
            { service: "web", key: "MODE", path: ["services", "web", "env", "MODE"] },
        ]);
        expect(patched).toBe(
            text
                .replace("      MODE: production\n", "")
                .replace(
                    "    domains: [shop.example.com]\n",
                    "    domains: [shop.example.com]\n    healthcheck:\n      path: /health\n",
                ),
        );
        expect(patched).toContain("extensions: [vector, postgis]");
    });

    it("writes the whole file again when its lines do not survive a round trip one for one", () => {
        const folded = "version: 1\nservices:\n  web: { port: 3000,\n    replicas: 2 }\n";
        const patched = patchFile(folded, [
            { service: "web", key: "replicas", path: ["services", "web", "replicas"], value: 4 },
        ]);
        expect(parseDocument(patched).toJS()).toEqual({ version: 1, services: { web: { port: 3000, replicas: 4 } } });
    });

    it("keeps a service's own map when its last key goes, and drops an Environment's", () => {
        const file =
            "version: 1\nservices:\n  web:\n    port: 3000\nenvironments:\n  production:\n    services:\n      web:\n        replicas: 3\n";
        const patched = patchFile(file, [
            { service: "web", key: "port", path: ["services", "web", "port"] },
            { service: "web", key: "replicas", path: ["environments", "production", "services", "web", "replicas"] },
        ]);
        expect(parseDocument(patched).toJS()).toEqual({
            version: 1,
            services: { web: {} },
            environments: { production: { services: {} } },
        });
    });
});

describe("writePatches", () => {
    const exported: FastployService = {
        port: 3000,
        replicas: 3,
        resources: { cpu: 1, memoryLimit: "1GB" },
        domains: ["shop.example.com", "www.example.com"],
    };

    it("writes each field's key as the export has it, and a variable with a reference under env", () => {
        const patches = writePatches(text, web, ["replicas", "cpuLimit", "domains", "env.MODE"], exported, {
            MODE: ref("db.MODE"),
        });
        expect(patches).toEqual([
            { service: "web", key: "replicas", path: ["services", "web", "replicas"], value: 3 },
            {
                service: "web",
                key: "resources",
                path: ["services", "web", "resources"],
                value: { cpu: 1, memoryLimit: "1GB" },
            },
            {
                service: "web",
                key: "domains",
                path: ["services", "web", "domains"],
                value: ["shop.example.com", "www.example.com"],
            },
            { service: "web", key: "MODE", path: ["services", "web", "env", "MODE"], value: ref("db.MODE") },
        ]);
        const patched = patchFile(text, patches);
        expect(patched).toContain("replicas: 3 # two for now");
        expect(parseDocument(patched).toJS().services.web.env).toEqual({
            MODE: ref("db.MODE"),
            DATABASE_URL: ref("db.DATABASE_URL"),
        });
    });

    it("writes into the Environment's section when the file sets it there or other Environments follow the file", () => {
        const scoped = `${text}environments:\n  production:\n    services:\n      web:\n        env: { MODE: live }\n`;
        const [variable] = writePatches(scoped, web, ["env.MODE"], {}, { MODE: ref("db.MODE") });
        expect(variable.path).toEqual(["environments", "production", "services", "web", "env", "MODE"]);
        const [replicas] = writePatches(text, { ...web, shared: true }, ["replicas"], { replicas: 4 }, {});
        expect(replicas.path).toEqual(["environments", "production", "services", "web", "replicas"]);
        const [command] = writePatches(
            text,
            { ...web, shared: true },
            ["containerCommand"],
            { command: "yarn start" },
            {},
        );
        expect(command.path).toEqual(["services", "web", "command"]);
    });

    it("says outright what the export leaves to defaults, and drops a database's removed extension", () => {
        const patches = writePatches(text, web, ["replicas", "protection", "extensions.postgis"], {}, {});
        expect(patches.map(({ key, value }) => [key, value])).toEqual([
            ["replicas", 1],
            ["protection", "none"],
        ]);
        const [extension] = writePatches(text, { ...web, service: "db" }, ["extensions.postgis"], {}, {});
        const both = writePatches(text, { ...web, service: "db" }, ["extensions.postgis", "extensions.vector"], {}, {});
        expect(both).toEqual([
            { service: "db", key: "extensions", path: ["services", "db", "extensions"], value: undefined },
        ]);
        expect(extension).toEqual({
            service: "db",
            key: "extensions",
            path: ["services", "db", "extensions"],
            value: ["vector"],
        });
    });

    it("writes a dashboard change to public ports as expose, for the Environment when other ones follow the file", () => {
        const expose = [{ port: 3000, public: 30300, protocol: "udp" as const }];
        expect(writePatches(text, web, ["publicPorts"], { expose }, {})).toEqual([
            { service: "web", key: "expose", path: ["services", "web", "expose"], value: expose },
        ]);
        const [scoped] = writePatches(text, { ...web, shared: true }, ["publicPorts"], { expose }, {});
        expect(scoped.path).toEqual(["environments", "production", "services", "web", "expose"]);
        // Removing the last one keeps the key, so the file still owns the App's ports.
        const [none] = writePatches(text, web, ["publicPorts"], {}, {});
        expect(none.value).toEqual([]);
        expect(patchFile(text, [none])).toContain("    expose: []");
    });

    it("never writes a value without a reference: the name moves to secrets and the value stays in Fastploy", () => {
        const url = "postgres://shop:hunter2-pa55@db.internal:5432/shop";
        const scoped = `${text}environments:\n  production:\n    services:\n      web:\n        env: { DATABASE_URL: x }\n`;
        const patches = writePatches(scoped, web, ["env.DATABASE_URL", "env.API_KEY"], {}, { DATABASE_URL: url });
        expect(patches).toEqual([
            { service: "web", key: "DATABASE_URL", path: ["services", "web", "env", "DATABASE_URL"], secret: true },
            {
                service: "web",
                key: "DATABASE_URL",
                path: ["environments", "production", "services", "web", "env", "DATABASE_URL"],
                secret: true,
            },
            { service: "web", key: "secrets", path: ["services", "web", "secrets"], value: ["DATABASE_URL"] },
        ]);
        const patched = patchFile(scoped, patches);
        const lines = patchLines(patches);
        for (const written of [patched, ...lines, proposalTitle(patches)]) expect(written).not.toContain("hunter2");
        expect(lines[0]).toBe("DATABASE_URL moved to secrets; its value stays in Fastploy");
        const file = parseDocument(patched).toJS();
        expect(file.services.web.env).toEqual({ MODE: "production" });
        expect(file.services.web.secrets).toEqual(["DATABASE_URL"]);
        expect(file.environments.production.services).toEqual({});
    });

    it("takes a name out of secrets when its value gains a reference or the App no longer has it", () => {
        const listed = "version: 1\nservices:\n  web:\n    secrets: [API_KEY, TOKEN, KEPT]\n";
        const patches = writePatches(
            listed,
            web,
            ["env.API_KEY", "env.TOKEN", "env.KEPT"],
            {},
            {
                API_KEY: ref("vault.API_KEY"),
                KEPT: "still-secret",
            },
        );
        const file = parseDocument(patchFile(listed, patches)).toJS();
        expect(file.services.web).toEqual({ env: { API_KEY: ref("vault.API_KEY") }, secrets: ["KEPT"] });
        expect(JSON.stringify(patches)).not.toContain("still-secret");
        expect(writePatches(listed, web, ["env.KEPT"], {}, { KEPT: "still-secret" })).toEqual([]);
    });

    it("writes a plain setting as a literal, and keeps a credential's value out of the file", () => {
        const patches = writePatches(
            text,
            web,
            ["env.LOG_LEVEL", "env.STRIPE_TOKEN"],
            {},
            {
                LOG_LEVEL: "debug",
                STRIPE_TOKEN: "abc123",
            },
        );
        const file = parseDocument(patchFile(text, patches)).toJS();
        expect(file.services.web.env).toMatchObject({ LOG_LEVEL: "debug" });
        expect(file.services.web.env?.STRIPE_TOKEN).toBeUndefined();
        expect(file.services.web.secrets).toContain("STRIPE_TOKEN");
        expect(JSON.stringify(patches)).not.toContain("abc123");
    });

    it("writes autoscaling instead of a fixed number of Replicas", () => {
        const patches = writePatches(text, web, ["autoscalingMaxReplicas"], { autoscale: { min: 1, max: 4 } }, {});
        expect(parseDocument(patchFile(text, patches)).toJS().services.web).toMatchObject({
            autoscale: { min: 1, max: 4 },
        });
        expect(parseDocument(patchFile(text, patches)).toJS().services.web.replicas).toBeUndefined();
    });

    it("writes the variables used at build to build.env alone, keeping the rest of build", () => {
        const built = text.replace(
            "    port: 3000",
            "    build: { method: dockerfile, args: { MODE: x } }\n    port: 3000",
        );
        const exported = { build: { method: "dockerfile" as const, env: ["NPM_TOKEN"] } };
        const patches = writePatches(built, web, ["buildVariableNames"], exported, {});
        expect(patches).toEqual([
            { service: "web", key: "build.env", path: ["services", "web", "build", "env"], value: ["NPM_TOKEN"] },
        ]);
        expect(parseDocument(patchFile(built, patches)).toJS().services.web.build).toEqual({
            method: "dockerfile",
            args: { MODE: "x" },
            env: ["NPM_TOKEN"],
        });
        expect(proposalTitle(patches)).toBe("Update web's build.env in fastploy.yaml");
    });
});

describe("removePatches", () => {
    it("removes the keys from the service and its Environment's section, and nothing a file lacks", () => {
        const scoped = `${text}environments:\n  production:\n    services:\n      web:\n        replicas: 5\n`;
        const patches = removePatches(scoped, web, ["replicas", "env.MODE", "healthCheckTcpPort"]);
        expect(patches.map(({ path }) => path.join("."))).toEqual([
            "services.web.replicas",
            "environments.production.services.web.replicas",
            "services.web.env.MODE",
        ]);
        const file = parseDocument(patchFile(scoped, patches)).toJS();
        expect(file.services.web.replicas).toBeUndefined();
        expect(file.services.web.env).toEqual({ DATABASE_URL: ref("db.DATABASE_URL") });
        expect(file.environments.production.services).toEqual({});
    });

    it("removes build.env and the build map it leaves empty", () => {
        const built = text.replace("    port: 3000", "    build: { env: [NPM_TOKEN] }\n    port: 3000");
        const patches = removePatches(built, web, ["buildVariableNames"]);
        expect(patches).toEqual([{ service: "web", key: "build.env", path: ["services", "web", "build", "env"] }]);
        expect(parseDocument(patchFile(built, patches)).toJS().services.web.build).toBeUndefined();
    });

    it("drops an extension from the database's list", () => {
        const patches = removePatches(text, { ...web, service: "db" }, ["extensions.vector"]);
        expect(patches).toEqual([
            { service: "db", key: "extensions", path: ["services", "db", "extensions"], value: ["postgis"] },
        ]);
    });
});

describe("proposalTitle and patchLines", () => {
    const set = (service: string, key: string, value?: unknown) => ({
        service,
        key,
        path: ["services", service, key],
        value,
    });

    it("names one change plainly, and several by their keys or services", () => {
        expect(proposalTitle([set("web", "replicas", 3)])).toBe("Set web's replicas to 3 in fastploy.yaml");
        expect(proposalTitle([set("web", "replicas")])).toBe("Remove web's replicas from fastploy.yaml");
        expect(proposalTitle([set("web", "resources", { cpu: 1 })])).toBe("Update web's resources in fastploy.yaml");
        expect(proposalTitle([set("web", "replicas", 3), set("web", "autoscale"), set("web", "domains", [])])).toBe(
            "Update web's replicas, autoscale and domains in fastploy.yaml",
        );
        expect(proposalTitle([set("web", "replicas", 3), set("db", "volume", "20GB")])).toBe(
            "Update web and db in fastploy.yaml",
        );
        expect(proposalTitle([set("web", "MODE", "x".repeat(41))])).toBe("Update web's MODE in fastploy.yaml");
    });

    it("lists each change with its path and value", () => {
        expect(patchLines([set("web", "replicas", 3), set("web", "domains")])).toEqual([
            "set services.web.replicas to 3",
            "remove services.web.domains",
        ]);
    });
});

describe("overrideValues", () => {
    it("shows each overridden key in the dashboard and in the file, and no variable's value", () => {
        const dashboard = { replicas: 3, resources: { cpu: 1 } } as FastployService;
        const file = { resources: { cpu: 0.5 } } as FastployService;
        expect(overrideValues(["replicas", "cpuLimit", "env.TOKEN", "extensions.vector"], dashboard, file)).toEqual([
            { key: "replicas", dashboard: "3", file: "1" },
            { key: "resources", dashboard: '{"cpu":1}', file: '{"cpu":0.5}' },
            { key: "env.TOKEN" },
            { key: "extensions.vector" },
        ]);
        expect(overrideValues(["replicas"], undefined, undefined).map(({ key }) => key)).toEqual([
            "replicas",
            "autoscale",
        ]);
    });
});
