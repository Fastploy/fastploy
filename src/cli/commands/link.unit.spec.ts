import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
    compute,
    DASHBOARD_PROJECT,
    environment,
    fakeApi,
    LINK,
    project,
    run,
    stackSummary,
    tempFolder,
    tempRepository,
    testContext,
} from "../cli-test.fixture";
import { link, unlink } from "./link";

const routes = {
    "GET /api/v1/projects": [project()],
    "GET /api/v1/environments?projectId=project": [environment()],
};

describe("link", () => {
    it("links the Environment to this repository's file and writes .fastploy/link.json", async () => {
        const { root } = tempRepository();
        const server = fakeApi({ ...routes, "POST /api/v1/stacks": stackSummary() });
        const result = await run(
            link,
            testContext({ cwd: root, fetch: server.fetch }),
            "--project",
            "Shop",
            "--environment",
            "production",
            "--path",
            "deploy/fastploy.yaml",
        );
        expect(server.calls.at(-1)?.body).toEqual({
            environmentId: "environment",
            repository: { owner: "acme", name: "shop" },
            path: "deploy/fastploy.yaml",
        });
        expect(result.text).toContain("Linked acme/shop@main to Shop / Production.");
        expect(JSON.parse(await readFile(path.join(root, ".fastploy", "link.json"), "utf8"))).toEqual({
            projectId: "project",
            environmentId: "environment",
        });
    });

    it("sets whether a push deploys by itself, on a new link and on the existing one", async () => {
        const { root } = tempRepository();
        const server = fakeApi({ ...routes, "POST /api/v1/stacks": stackSummary() });
        const context = testContext({ cwd: root, fetch: server.fetch });
        await run(link, context, "--project", "Shop", "--environment", "production", "--no-auto-deploy");
        expect(server.calls.at(-1)?.body).toMatchObject({ autoDeploy: false });

        const linked = fakeApi({
            ...routes,
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "POST /api/v1/stacks/stack/settings": stackSummary({ autoDeploy: true }),
        });
        const again = testContext({ cwd: root, fetch: linked.fetch });
        const result = await run(link, again, "--project", "Shop", "--environment", "production", "--auto-deploy");
        expect(linked.calls.find(({ path: call }) => call.endsWith("/settings"))?.body).toEqual({ autoDeploy: true });
        expect(result.text).toContain("A push to main deploys by itself when its plan is safe.");

        // The link already deploys only on request, so there is nothing to change, nor without either flag.
        linked.calls.length = 0;
        await run(link, again, "--project", "Shop", "--environment", "production", "--no-auto-deploy");
        await run(link, again, "--project", "Shop", "--environment", "production");
        expect(linked.calls.some(({ method }) => method === "POST")).toBe(false);
        await expect(
            run(link, again, "--project", "Shop", "--environment", "production", "--auto-deploy", "--no-auto-deploy"),
        ).rejects.toThrow("Pass --auto-deploy or --no-auto-deploy, not both.");
    });

    it("turns pull request previews on for the Environment, and off again", async () => {
        const { root } = tempRepository();
        const server = fakeApi({
            ...routes,
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "POST /api/v1/stacks/stack/previews": ({ body }: { body: { enabled: boolean } }) =>
                stackSummary({ previews: body.enabled }),
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        const on = await run(link, context, "--project", "Shop", "--environment", "production", "--previews");
        expect(server.calls.at(-1)?.body).toEqual({ enabled: true });
        expect(on.text).toContain("Each pull request into it gets an Environment Preview.");
        // Already off: nothing to change.
        server.calls.length = 0;
        await run(link, context, "--project", "Shop", "--environment", "production", "--no-previews");
        expect(server.calls.some(({ path: call }) => call.endsWith("/previews"))).toBe(false);
    });

    it("creates a missing Project and Environment with --create, on the only Compute, then links", async () => {
        const { root } = tempRepository();
        let created: object | undefined;
        const environments: object[] = [];
        const server = fakeApi({
            "GET /api/v1/projects": () => (created ? [created] : []),
            "POST /api/v1/projects": () => {
                created = project({ name: "Lab" });
                environments.push(environment({ id: "production", computeId: "c1" }));
                return created;
            },
            "GET /api/v1/computes": [compute({ id: "c1", name: "internal-compute" })],
            "GET /api/v1/environments?projectId=project": () => environments,
            "GET /api/v1/repository?owner=acme&name=shop": { defaultBranch: "main" },
            "POST /api/v1/environments": () => {
                environments.push(environment({ id: "staging", name: "Staging", slug: "staging", computeId: "c1" }));
                return environments.at(-1);
            },
            "POST /api/v1/stacks": stackSummary(),
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        await run(link, context, "--project", "Lab", "--environment", "Staging", "--create");

        const posted = server.calls.filter(({ method }) => method === "POST").map(({ path, body }) => [path, body]);
        expect(posted.slice(0, 2)).toEqual([
            ["/api/v1/projects", { name: "Lab", computeId: "c1" }],
            // A new Environment runs beside the Project's first.
            ["/api/v1/environments", { projectId: "project", name: "Staging", type: "STAGING", computeId: "c1" }],
        ]);
        expect(JSON.parse(await readFile(path.join(root, ".fastploy", "link.json"), "utf8"))).toMatchObject({
            projectId: "project",
            environmentId: "staging",
        });

        // Both exist now: nothing more is created.
        server.calls.length = 0;
        await run(link, context, "--project", "Lab", "--environment", "Staging", "--create");
        expect(server.calls.filter(({ method, path }) => method === "POST" && path !== "/api/v1/stacks")).toEqual([]);
    });

    it("needs both names to create, and a Compute when there are several", async () => {
        const { root } = tempRepository();
        const server = fakeApi({
            "GET /api/v1/projects": [],
            "GET /api/v1/computes": [compute({ id: "c1", name: "Main" }), compute({ id: "c2", name: "Edge" })],
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        await expect(run(link, context, "--project", "Lab", "--create")).rejects.toThrow(
            "--create needs the names of the Project and the Environment",
        );
        await expect(
            run(link, context, "--project", "Lab", "--environment", "Production", "--create"),
        ).rejects.toMatchObject({ code: "choice_required", message: "Choose a Compute with --compute: Main, Edge." });

        const empty = fakeApi({ "GET /api/v1/projects": [], "GET /api/v1/computes": [] });
        await expect(
            run(
                link,
                testContext({ cwd: root, fetch: empty.fetch }),
                "--project",
                "Lab",
                "--environment",
                "Production",
                "--create",
            ),
        ).rejects.toMatchObject({
            code: "no_compute",
            message:
                "This Organization has no Compute to run on yet. A person connects a Server in the dashboard, under Compute, Add Server; then run this again.",
        });
    });

    it("never assumes the only Project or Environment, since linking decides where the repository deploys", async () => {
        const { root } = tempRepository();
        const server = fakeApi(routes);
        await expect(run(link, testContext({ cwd: root, fetch: server.fetch }))).rejects.toMatchObject({
            code: "choice_required",
            message: "Choose a Project with --project: Shop.",
            details: { choices: [{ id: "project", name: "Shop" }] },
        });
        const answers = ["1", "1"];
        const person = testContext({
            cwd: root,
            fetch: server.fetch,
            interactive: true,
            prompt: async () => answers.shift() ?? "",
        });
        await expect(run(link, person)).rejects.toThrow();
        expect(answers).toEqual([]);
    });

    it("links another Environment of the Project next to the default, which it keeps", async () => {
        const { root } = tempRepository(LINK);
        const staging = stackSummary({
            id: "stage-stack",
            environmentId: "env-staging",
            environment: { name: "Staging", slug: "staging", type: "STAGING" },
        });
        const twoEnvironments = (linked: unknown) =>
            fakeApi({
                "GET /api/v1/projects": [project()],
                "GET /api/v1/environments?projectId=project": [
                    environment(),
                    environment({ id: "env-staging", name: "Staging", slug: "staging" }),
                ],
                "POST /api/v1/stacks": staging,
                "GET /api/v1/environments/environment/stack": linked,
            });
        const chosen = ["--project", "Shop", "--environment", "Staging"];

        const kept = await run(
            link,
            testContext({ cwd: root, fetch: twoEnvironments(stackSummary()).fetch }),
            ...chosen,
        );

        expect(kept.text).toBe(
            "Linked acme/shop@main to Shop / Staging. It deploys only on request. .fastploy/link.json still names Production: add --environment staging to act on Staging, or delete .fastploy/link.json and link again to make Staging the default. Next: fastploy deploy --environment staging.",
        );
        expect(kept.data).toMatchObject({ id: "stage-stack", linkFile: "kept" });
        expect(JSON.parse(await readFile(path.join(root, ".fastploy", "link.json"), "utf8"))).toEqual(LINK);

        // A link to an Environment that no longer follows the file is replaced.
        const gone = twoEnvironments(() => Response.json({}, { status: 404 }));
        const replaced = await run(link, testContext({ cwd: root, fetch: gone.fetch }), ...chosen);
        expect(replaced.data).toMatchObject({ linkFile: "written" });
        expect(JSON.parse(await readFile(path.join(root, ".fastploy", "link.json"), "utf8"))).toEqual({
            projectId: "project",
            environmentId: "env-staging",
        });
    });

    it("suggests --create when the Project or Environment does not exist", async () => {
        const { root } = tempRepository();
        const server = fakeApi(routes);
        const context = testContext({ cwd: root, fetch: server.fetch });
        await expect(run(link, context, "--project", "Shop", "--environment", "Staging")).rejects.toMatchObject({
            code: "not_found",
            message:
                "No Environment named Staging. Choose one of: Production. Add --create to make it; if it exists, your group may not cover the whole Project.",
        });
    });

    it("reuses an existing link of the same repository, and refuses another's", async () => {
        const { root } = tempRepository();
        const same = fakeApi({ ...routes, "GET /api/v1/environments/environment/stack": stackSummary() });
        await run(
            link,
            testContext({ cwd: root, fetch: same.fetch }),
            "--project",
            "Shop",
            "--environment",
            "production",
        );
        expect(same.calls.some(({ method }) => method === "POST")).toBe(false);

        const other = stackSummary({
            repository: { owner: "acme", name: "blog", branch: "main", path: "fastploy.yaml" },
        });
        const taken = fakeApi({ ...routes, "GET /api/v1/environments/environment/stack": other });
        const chosen = ["--project", "Shop", "--environment", "production"];
        await expect(run(link, testContext({ cwd: root, fetch: taken.fetch }), ...chosen)).rejects.toThrow(
            "Production already follows acme/blog. Unlink it first with fastploy unlink or in the dashboard, or link only this folder with --no-file.",
        );
        const broken = fakeApi({
            ...routes,
            "GET /api/v1/environments/environment/stack": () => Response.json({}, { status: 500 }),
        });
        await expect(run(link, testContext({ cwd: root, fetch: broken.fetch }), ...chosen)).rejects.toMatchObject({
            code: "server_error",
        });
    });

    it("refuses another branch or file than the Environment already follows, and accepts the same", async () => {
        const { root } = tempRepository();
        const server = fakeApi({ ...routes, "GET /api/v1/environments/environment/stack": stackSummary() });
        const context = testContext({ cwd: root, fetch: server.fetch });
        const named = ["--project", "Shop", "--environment", "production"];
        for (const other of [
            ["--branch", "release"],
            ["--path", "deploy/fastploy.yaml"],
        ])
            await expect(run(link, context, ...named, "--no-auto-deploy", ...other)).rejects.toMatchObject({
                code: "already_linked",
                message:
                    "Production already follows fastploy.yaml on main. Unlink it first with fastploy unlink --project Shop --environment production, then link again; its services keep running.",
            });
        await run(link, context, ...named, "--branch", "main", "--path", "./fastploy.yaml");
        expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
    });

    it("links only the folder where there is no GitHub remote, or with --no-file", async () => {
        const chosen = ["--project", "Shop", "--environment", "production"];
        for (const [root, options] of [
            [tempFolder(), chosen],
            [tempRepository().root, [...chosen, "--no-file"]],
        ] as const) {
            const server = fakeApi(DASHBOARD_PROJECT);
            const result = await run(link, testContext({ cwd: root, fetch: server.fetch }), ...options);
            expect(result.text).toContain("Linked this folder to Shop / Production");
            expect(JSON.parse(await readFile(path.join(root, ".fastploy", "link.json"), "utf8"))).toEqual(LINK);
            expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
        }
    });

    it("needs a GitHub remote for what only an Environment that follows a file takes", async () => {
        const context = testContext({ cwd: tempFolder() });
        await expect(run(link, context, "--branch", "main")).rejects.toMatchObject({ code: "no_repository" });
        await expect(run(link, context, "--no-file", "--previews")).rejects.toMatchObject({ code: "usage" });
    });

    it("creates nothing with --create when the link would be refused", async () => {
        const { root } = tempRepository();
        const server = fakeApi({
            "GET /api/v1/projects": [],
            "GET /api/v1/computes": [compute()],
            "GET /api/v1/repository?owner=acme&name=shop": () =>
                Response.json({ detail: "Fastploy's GitHub App cannot reach acme/shop." }, { status: 400 }),
            "POST /api/v1/projects": project({ name: "Lab" }),
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        const create = ["--project", "Lab", "--create", "--environment"];

        await expect(run(link, context, ...create, "Production")).rejects.toThrow("cannot reach acme/shop");
        await expect(run(link, context, ...create, "x".repeat(200))).rejects.toMatchObject({ code: "usage" });
        await expect(run(link, context, ...create, "Production", "--path", "../fastploy.yaml")).rejects.toMatchObject({
            code: "usage",
        });
        expect(server.calls.filter(({ method }) => method === "POST")).toEqual([]);
    });

    it("says what it made when linking fails after all, and running it again finishes", async () => {
        const { root } = tempRepository();
        let created: object[] = [];
        let refused = true;
        const server = fakeApi({
            "GET /api/v1/projects": () => created,
            "GET /api/v1/computes": [compute()],
            "GET /api/v1/repository?owner=acme&name=shop": { defaultBranch: "main" },
            "POST /api/v1/projects": () => {
                created = [project({ name: "Lab" })];
                return created[0];
            },
            "GET /api/v1/environments?projectId=project": [environment()],
            "POST /api/v1/stacks": () =>
                refused ? Response.json({ detail: "GitHub is down." }, { status: 400 }) : stackSummary(),
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        const command = ["--project", "Lab", "--environment", "Production", "--create"];

        await expect(run(link, context, ...command)).rejects.toThrow(
            "GitHub is down. The Project Lab was created; run the same command again to link it.",
        );
        refused = false;
        expect((await run(link, context, ...command)).text).toContain("Linked acme/shop@main to Lab / Production.");
        expect(server.calls.filter(({ contract }) => contract === "saveProject")).toHaveLength(1);
    });

    it("does nothing about Zeeli Vault without a .zeeli-vault.json in the repository", async () => {
        const { root } = tempRepository();
        const server = fakeApi({ ...routes, "POST /api/v1/stacks": stackSummary() });
        const result = await run(
            link,
            testContext({ cwd: root, fetch: server.fetch }),
            "--project",
            "Shop",
            "--environment",
            "production",
        );
        expect(server.calls.some(({ path }) => path.endsWith("/zeeli-vault"))).toBe(false);
        expect(result.text).toBe(
            "Linked acme/shop@main to Shop / Production. It deploys only on request. Wrote .fastploy/link.json; commit it so teammates and agents share the link. Next: fastploy deploy.",
        );
        expect(result.data).not.toHaveProperty("zeeliVault");
    });

    it("links Zeeli Vault through the installation when .zeeli-vault.json names a Vault project", async () => {
        const { root } = tempRepository();
        writeFileSync(path.join(root, ".zeeli-vault.json"), JSON.stringify({ projectId: "vproj-1" }));
        const server = fakeApi({
            ...routes,
            "POST /api/v1/stacks": stackSummary(),
            "POST /api/v1/environments/environment/zeeli-vault": { vaultProjectName: "P", vaultEnvironmentName: "E" },
        });
        const result = await run(
            link,
            testContext({ cwd: root, fetch: server.fetch }),
            "--project",
            "Shop",
            "--environment",
            "production",
        );
        const call = server.calls.find(({ path }) => path === "/api/v1/environments/environment/zeeli-vault");
        expect(call?.body).toEqual({ vaultProjectId: "vproj-1" });
        expect(result.text).toContain("Secrets come from Zeeli Vault P / E.");
        expect(result.data).toMatchObject({ zeeliVault: { vaultProjectName: "P", vaultEnvironmentName: "E" } });
    });

    it("reports a Zeeli Vault problem without failing the link", async () => {
        const { root } = tempRepository();
        writeFileSync(path.join(root, ".zeeli-vault.json"), "{}");
        const server = fakeApi({
            ...routes,
            "POST /api/v1/stacks": stackSummary(),
            "POST /api/v1/environments/environment/zeeli-vault": () =>
                Response.json({ detail: "Zeeli Vault is not installed." }, { status: 400 }),
        });
        const result = await run(
            link,
            testContext({ cwd: root, fetch: server.fetch }),
            "--project",
            "Shop",
            "--environment",
            "production",
        );
        expect(result.text).toContain("Zeeli Vault is not linked: Zeeli Vault is not installed.");
        expect(result.data).toMatchObject({ zeeliVault: { problem: "Zeeli Vault is not installed." } });
    });

    it("unlinks after confirmation, keeps the services, and removes the link file of that Environment", async () => {
        const { root } = tempRepository(LINK);
        const server = fakeApi({
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "DELETE /api/v1/stacks/stack": () => new Response(null, { status: 204 }),
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        await expect(run(unlink, context)).rejects.toMatchObject({
            code: "confirmation_required",
        });
        const result = await run(unlink, context, "--yes");
        expect(server.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/v1/stacks/stack" });
        expect(result.data).toMatchObject({ removedLink: true });
        await expect(readFile(path.join(root, ".fastploy", "link.json"), "utf8")).rejects.toThrow();
    });

    it("forgets the link of a folder whose Environment follows no file", async () => {
        const root = tempFolder(LINK);
        const server = fakeApi(DASHBOARD_PROJECT);
        const context = testContext({ cwd: root, fetch: server.fetch });
        const result = await run(unlink, context);
        expect(result.text).toBe("This folder is no longer linked to Production; its services keep running.");
        await expect(readFile(path.join(root, ".fastploy", "link.json"), "utf8")).rejects.toThrow();
        expect(server.calls.every(({ method }) => method === "GET")).toBe(true);
    });
});
