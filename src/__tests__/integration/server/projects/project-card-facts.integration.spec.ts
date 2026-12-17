import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import projectService from "@/server/projects/project.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

describe("Project card facts", () => {
    const ctx = createPrismaTestContext("project-card-facts");

    it("reads each App's logo, reach, newest Deployment and variables, only in the Organization", async () => {
        const client = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("project-card-facts");
        const { project, environment } = await createTestProjectAndEnvironment(
            "project-card-facts",
            organization.id,
            compute.id,
        );
        const inProject = { projectId: project.id, environmentId: environment.id };
        const web = await client.app.create({
            data: {
                ...inProject,
                name: "web",
                iconSource: "node.svg",
                encryptedVariables: EnvVarUtils.encrypt({ DATABASE_URL: "${{db.DATABASE_URL}}" }),
            },
        });
        const db = await client.app.create({
            data: { ...inProject, name: "db", appType: "POSTGRES", publicDomain: `db-${web.id}.example.test` },
        });
        const mysql = await client.app.create({
            data: { ...inProject, name: "mysql", appType: "MYSQL", publicDomain: `mysql-${web.id}.example.test` },
        });
        await client.appDomain.create({ data: { appId: web.id, hostname: `${web.id}.example.test`, port: 3000 } });
        const deployment = (id: string, triggeredBy: string | null) => ({
            id,
            appId: web.id,
            forceBuild: false,
            trigger: "deploy",
            triggeredBy,
        });
        await client.appDeployment.create({ data: deployment(`${web.id}-1`, "Ada Lovelace") });
        await client.appDeployment.create({ data: deployment(`${web.id}-2`, null) });

        const other = await createTestOrganizationAndCompute("project-card-facts");
        const theirs = await projectService.getCardFacts(other.organization.id, [web.id], new Set([web.id]));
        expect(theirs.facts.size).toBe(0);
        expect(theirs.variables.size).toBe(0);

        const ours = await projectService.getCardFacts(organization.id, [web.id, db.id, mysql.id], new Set([web.id]));
        expect(ours.facts.get(web.id)).toEqual({
            appType: "APP",
            iconSource: "node.svg",
            public: true,
            lastDeployment: { id: `${web.id}-2`, triggeredBy: null },
        });
        // PostgreSQL shares the public port; MySQL needs a port of its own before the Internet reaches it.
        expect(ours.facts.get(db.id)).toMatchObject({ appType: "POSTGRES", public: true, lastDeployment: null });
        expect(ours.facts.get(mysql.id)?.public).toBe(false);
        // Only the preview's Apps have their variables read.
        expect(ours.variables).toEqual(new Map([[web.id, { DATABASE_URL: "${{db.DATABASE_URL}}" }]]));
        expect(await projectService.getCardFacts(organization.id, [], new Set())).toEqual({
            facts: new Map(),
            variables: new Map(),
        });
    });
});
