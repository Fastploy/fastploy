import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { environment, fakeApi, LINK, project, run, tempRepository, testContext } from "../cli-test.fixture";
import { init, pull, schema, validate } from "./file";

describe("validate", () => {
    it("reports the services of a valid file and each problem of an invalid one", async () => {
        const { root } = tempRepository();
        const valid = await run(validate, testContext({ cwd: root }));
        expect(valid).toMatchObject({ text: "fastploy.yaml is valid: web.", exitCode: 0 });

        await writeFile(path.join(root, "other.yaml"), "version: 1\nservices:\n  web:\n    port: 0\n");
        const invalid = await run(validate, testContext({ cwd: root }), "other.yaml");
        expect(invalid.exitCode).toBe(1);
        expect(invalid.text).toMatch(/^other\.yaml has 1 problem:\n {2}line 4, services\.web\.port: /);
        await expect(run(validate, testContext({ cwd: root }), "missing.yaml")).rejects.toThrow("does not exist");
    });
});

describe("init", () => {
    it("writes a web service and the databases the packages point to", async () => {
        const { root } = tempRepository();
        await writeFile(
            path.join(root, "package.json"),
            JSON.stringify({ dependencies: { "@prisma/client": "7", ioredis: "5", "@clickhouse/client": "1" } }),
        );
        await writeFile(path.join(root, "Dockerfile"), "FROM node\nEXPOSE 8080\n");
        await mkdir(path.join(root, "prisma", "migrations"), { recursive: true });
        await expect(run(init, testContext({ cwd: root }))).rejects.toThrow("exists. Pass --force");
        const result = await run(init, testContext({ cwd: root }), "--force");
        expect(result.data).toMatchObject({ services: ["web", "db", "cache", "clickhouse"] });
        const file = await readFile(path.join(root, "fastploy.yaml"), "utf8");
        expect(file).toContain("    port: 8080\n");
        expect(file).toContain("    predeploy: npx prisma migrate deploy\n");
        expect(file).toContain(`      REDIS_URL: \${{cache.URL}}\n`);
        expect(file).toContain("  db:\n    database: postgres\n");
        expect(file).toContain(`      CLICKHOUSE_URL: \${{clickhouse.DATABASE_URL}}\n`);
        expect(file).toContain("  clickhouse:\n    database: clickhouse\n");
    });

    it("builds the one folder that holds the app when the repository root has none", async () => {
        const { root, git } = tempRepository();
        git("rm", "-q", "fastploy.yaml");
        await mkdir(path.join(root, "app"));
        await mkdir(path.join(root, "scripts"));
        await writeFile(path.join(root, "app", "package.json"), JSON.stringify({ dependencies: { pg: "8" } }));
        await writeFile(path.join(root, "app", "Dockerfile"), "FROM node\nEXPOSE 3000\n");
        await writeFile(path.join(root, "compose.yaml"), "services: {}\n");
        const result = await run(init, testContext({ cwd: root }));
        expect(result.data).toMatchObject({ services: ["web", "db"] });
        expect(await readFile(path.join(root, "fastploy.yaml"), "utf8")).toContain(
            "  web:\n    build: { root: app }\n    port: 3000\n",
        );
    });

    it("writes one web service for a repository without packages", async () => {
        const { root, git } = tempRepository();
        git("rm", "-q", "fastploy.yaml");
        const result = await run(init, testContext({ cwd: root }));
        expect(result.data).toMatchObject({ services: ["web"] });
        expect(await readFile(path.join(root, "fastploy.yaml"), "utf8")).toContain("port: 3000");
    });
});

describe("pull", () => {
    it("writes the linked Environment's export and lists what it left out", async () => {
        const { root } = tempRepository(LINK);
        const server = fakeApi({
            "GET /api/v1/projects": [project()],
            "GET /api/v1/environments?projectId=project": [
                environment(),
                environment({ id: "staging", name: "Staging", slug: "staging" }),
            ],
            "GET /api/v1/environments/staging/export": {
                yaml: "version: 1\nservices:\n  api: { image: nginx }\n",
                gaps: [{ app: "legacy", reason: "it builds from a Git URL." }],
            },
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        const result = await run(pull, context, "--environment", "staging", "--force");
        expect(result.text).toBe("Wrote fastploy.yaml from Staging.\nLeft out:\n  legacy: it builds from a Git URL.");
        expect(await readFile(path.join(root, "fastploy.yaml"), "utf8")).toContain("image: nginx");
        await expect(run(pull, context, "--environment", "qa")).rejects.toThrow(
            "No Environment named qa. Choose one of: Production, Staging.",
        );
    });

    it("opens a pull request that adds the export to this repository, or names GitHub's editor", async () => {
        const { root } = tempRepository(LINK);
        const environments = {
            "GET /api/v1/projects": [project()],
            "GET /api/v1/environments?projectId=project": [environment()],
        };
        const opened = fakeApi({
            ...environments,
            "POST /api/v1/environments/environment/export/pull-request": {
                kind: "pull-request",
                url: "https://github.com/acme/shop/pull/7",
                number: 7,
            },
        });
        const result = await run(pull, testContext({ cwd: root, fetch: opened.fetch }), "--pr");
        expect(result.text).toBe(
            "Opened pull request #7 adding fastploy.yaml from Production: https://github.com/acme/shop/pull/7",
        );
        expect(opened.calls.at(-1)?.body).toEqual({ repository: { owner: "acme", name: "shop" } });
        const edit = fakeApi({
            ...environments,
            "POST /api/v1/environments/environment/export/pull-request": {
                kind: "edit",
                url: "https://github.com/acme/shop/new/main",
                reason: "Fastploy's GitHub App can't write to acme/shop.",
            },
        });
        const fallback = await run(pull, testContext({ cwd: root, fetch: edit.fetch }), "--pr");
        expect(fallback.text).toBe(
            "Fastploy's GitHub App can't write to acme/shop.\nhttps://github.com/acme/shop/new/main",
        );
        expect(fallback.data).toMatchObject({ kind: "edit", environment: "Production" });
    });

    it("asks an agent to choose when the Project is ambiguous", async () => {
        const { root } = tempRepository();
        const server = fakeApi({
            "GET /api/v1/projects": [project({ id: "a", name: "Shop" }), project({ id: "b", name: "Blog" })],
        });
        await expect(run(pull, testContext({ cwd: root, fetch: server.fetch }))).rejects.toMatchObject({
            code: "choice_required",
            message: "Choose a Project with --project: Shop, Blog.",
            details: {
                choices: [
                    { id: "a", name: "Shop" },
                    { id: "b", name: "Blog" },
                ],
            },
        });
        const prompt = vi.fn(async () => "2");
        const person = testContext({ cwd: root, fetch: server.fetch, interactive: true, prompt });
        await expect(run(pull, person)).rejects.toThrow("No route GET /api/v1/environments?projectId=b");
        expect(person.logs).toEqual(["  1. Shop", "  2. Blog"]);
        const wrong = testContext({ cwd: root, fetch: server.fetch, interactive: true, prompt: async () => "9" });
        await expect(run(pull, wrong)).rejects.toThrow("Pick a number from 1 to 2.");
    });
});

describe("schema", () => {
    it("prints the JSON Schema for this origin, or the Markdown reference", async () => {
        const json = await run(schema, testContext());
        expect(json.data).toMatchObject({ $id: "https://fastploy.test/schema/v1.json", title: "fastploy.yaml" });
        const markdown = await run(schema, testContext(), "--markdown");
        expect(markdown.text).toMatch(/^# fastploy\.yaml/);
    });
});
