import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

export type SeededApp = {
    projectId: string;
    projectName: string;
    environmentId: string;
    appId: string;
    appName: string;
};

/** A Project with its Production Environment. */
export async function createProject(
    db: Prisma.TransactionClient,
    organizationId: string,
    computeId: string,
    name: string,
    createdAt: Date,
) {
    const project = await db.project.create({ data: { organizationId, name, createdAt } });
    const environmentId = randomUUID();
    await db.environment.create({
        data: {
            id: environmentId,
            organizationId,
            projectId: project.id,
            computeId,
            name: "Production",
            slug: "production",
            type: "PRODUCTION",
            protected: true,
            deployedAt: createdAt,
            createdAt,
        },
    });
    return { projectId: project.id, projectName: name, environmentId };
}

/** A Project whose Production Environment runs one App from a public image. */
export async function createProjectWithApp(
    db: Prisma.TransactionClient,
    organizationId: string,
    computeId: string,
    { projectName, appName, createdAt }: { projectName: string; appName: string; createdAt: Date },
): Promise<SeededApp> {
    const { projectId, environmentId } = await createProject(db, organizationId, computeId, projectName, createdAt);
    const app = await db.app.create({
        data: {
            name: appName,
            projectId,
            environmentId,
            sourceType: "CONTAINER",
            containerImageSource: "nginx:1.29",
            appPorts: { create: { port: 80 } },
            createdAt,
        },
    });
    return { projectId, projectName, environmentId, appId: app.id, appName };
}
