import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import variableRequestService from "@/server/apps/variable-request.service";
import computeService from "@/server/compute/compute.service";
import deploymentService from "@/server/deployments/deployment.service";
import appJobService from "@/server/jobs/app-job.service";
import environmentService from "@/server/projects/environment.service";
import projectService from "@/server/projects/project.service";
import { keyReaches, type RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import type { Access, Contract, ResourceKind } from "@/shared/api/contract";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

export type Subject = { appId?: string; projectId?: string; environmentId?: string };

type Resolution<Rows> = { rows: Rows; subject: Subject };

type ResolverInput = {
    organizationId: string;
    userId: string;
    /** So a lookup beyond the database runs only for someone who may read what it looks in. */
    identity: RequesterIdentity;
    id: string;
    params: Record<string, string>;
};

type Resolver<Rows> = {
    consumes?: readonly string[];
    load(input: ResolverInput): Promise<Resolution<Rows> | null | undefined>;
};

const db = () => dataAccess.client;

const own = <Row>(row: Row | null) => row && { rows: { row }, subject: {} };

const ofApp = <Row extends { id: string; projectId: string; environmentId: string }>(app: Row) => ({
    appId: app.id,
    projectId: app.projectId,
    environmentId: app.environmentId,
});

const appSelect = { select: { id: true, projectId: true, environmentId: true } } as const;

async function appIn(organizationId: string, appId: string) {
    const app = await appService.getByIdOrUndefinedForOrganization(organizationId, appId);
    return app && { rows: { app }, subject: ofApp(app) };
}

/** The App in the Organization, then the child in that App, so another App's child is not found either. */
function childOfApp<Child>(
    stored: (appId: string, id: string) => Promise<Child | null>,
    live?: (app: { id: string; environmentId: string }, id: string) => Promise<unknown>,
) {
    return {
        consumes: ["appId"],
        load: async ({ organizationId, identity, id, params }: ResolverInput) => {
            const app = await appIn(organizationId, params.appId ?? "");
            if (!app) return null;
            const row = await stored(app.rows.app.id, id);
            if (row) return app;
            // Anyone else must not make its Servers list Replicas or Builds, nor learn from a slow or failing Compute
            // that the App exists.
            if (!live || !readsApp(identity, app.subject)) return null;
            return (await live(app.rows.app, id)) ? app : null;
        },
    } satisfies Resolver<object>;
}

const readsApp = (identity: RequesterIdentity, subject: Subject) =>
    UserGroupUtils.sessionHasReadAccessForApp(identity.session, subject.appId ?? "") && keyReaches(identity, subject);

async function backupOf<Row>(organizationId: string, row: Row | null, appId: string | null | undefined) {
    if (!row) return null;
    if (!appId) return { rows: { row }, subject: {} };
    const app = await appIn(organizationId, appId);
    return app && { rows: { row }, subject: app.subject };
}

async function rowOfApp<Row extends { app: { id: string; projectId: string; environmentId: string } }>(
    row: Row | null,
) {
    return row && { rows: { row }, subject: ofApp(row.app) };
}

/** A missing or foreign resource is not found, for owners and admins alike. */
export const resolvers = {
    app: { load: ({ organizationId, id }) => appIn(organizationId, id) },
    /** Every Deployment has a request row, also before it has a rollout or a Build. */
    deployment: childOfApp(
        (appId, id) => db().appDeployment.findFirst({ where: { id, appId }, select: { id: true } }),
        (app, id) => deploymentService.getDeploymentHistoryEntryById(app.id, id),
    ),
    run: childOfApp(
        (appId, id) => db().appJobRun.findFirst({ where: { id, appId }, select: { id: true } }),
        (app, id) => appJobService.getRun(app.id, id),
    ),
    cronJob: childOfApp((appId, name) => db().appCronJob.findFirst({ where: { appId, name }, select: { id: true } })),
    appPort: childOfApp((appId, id) => db().appPort.findFirst({ where: { id, appId }, select: { id: true } })),
    appPublicPort: childOfApp((appId, id) =>
        db().appPublicPort.findFirst({ where: { id, appId }, select: { id: true } }),
    ),
    basicAuth: childOfApp((appId, id) => db().appBasicAuth.findFirst({ where: { id, appId }, select: { id: true } })),
    project: {
        load: async ({ organizationId, id }) => {
            const project = await projectService.getByIdOrUndefined(organizationId, id);
            return project && { rows: { project }, subject: { projectId: project.id } };
        },
    },
    environment: {
        load: async ({ organizationId, id }) => {
            const environment = await environmentService.getByIdForOrganization(organizationId, id);
            return (
                environment && {
                    rows: { environment },
                    subject: { projectId: environment.projectId, environmentId: environment.id },
                }
            );
        },
    },
    stack: {
        load: async ({ organizationId, id }) => {
            const stack = await db().stack.findFirst({ where: { id, organizationId } });
            return (
                stack && {
                    rows: { stack },
                    subject: { projectId: stack.projectId, environmentId: stack.environmentId },
                }
            );
        },
    },
    stackDeployment: {
        load: async ({ organizationId, id }) => {
            const stackDeployment = await db().stackDeployment.findFirst({
                where: { id, stack: { organizationId } },
                include: { stack: { select: { projectId: true, environmentId: true } } },
            });
            return stackDeployment && { rows: { stackDeployment }, subject: stackDeployment.stack };
        },
    },
    plan: {
        load: async ({ organizationId, id }) => {
            const plan = await db().stackDraft.findFirst({
                where: { id, stack: { organizationId } },
                select: { id: true, stack: { select: { projectId: true, environmentId: true } } },
            });
            return plan && { rows: { plan }, subject: plan.stack };
        },
    },
    compute: {
        load: async ({ organizationId, id }) => {
            const compute = await computeService.getByIdForOrganization(organizationId, id);
            return compute && { rows: { compute }, subject: {} };
        },
    },
    server: {
        load: async ({ organizationId, id }) =>
            own(await db().computeNode.findFirst({ where: { id, compute: { organizationId } } })),
    },
    build: {
        load: async ({ organizationId, id }) =>
            rowOfApp(
                await db().appDeployment.findFirst({
                    where: { buildJobName: id, app: { project: { organizationId } } },
                    include: { app: appSelect },
                }),
            ),
    },
    appDomain: {
        consumes: ["appId"],
        load: async ({ organizationId, id, params }) =>
            rowOfApp(
                await db().appDomain.findFirst({
                    where: { id, appId: params.appId ?? "", app: { project: { organizationId } } },
                    include: { app: appSelect },
                }),
            ),
    },
    volume: {
        load: async ({ organizationId, id }) =>
            rowOfApp(
                await db().appVolume.findFirst({
                    where: { id, app: { project: { organizationId } } },
                    include: { app: appSelect },
                }),
            ),
    },
    restorePoint: {
        load: async ({ organizationId, id }) => {
            const row = await db().volumeSnapshot.findFirst({
                where: { id, volume: { app: { project: { organizationId } } } },
                include: { volume: { include: { app: appSelect } } },
            });
            return row?.volume ? rowOfApp({ ...row, volumeId: row.volume.id, app: row.volume.app }) : null;
        },
    },
    returnedVolume: {
        load: async ({ organizationId, id }) => {
            const row = await db().returnedVolume.findFirst({
                where: { handle: id, server: { compute: { organizationId } } },
            });
            const app = row?.appId
                ? await db().app.findFirst({ where: { id: row.appId, project: { organizationId } }, ...appSelect })
                : null;
            return rowOfApp(row && app ? { ...row, app } : null);
        },
    },
    domain: {
        load: async ({ organizationId, id }) => own(await db().domain.findFirst({ where: { id, organizationId } })),
    },
    backupPolicy: {
        load: async ({ organizationId, id }) => {
            const row = await db().backupPolicy.findFirst({ where: { id, organizationId } });
            return backupOf(organizationId, row, row?.appId);
        },
    },
    recoveryPoint: {
        load: async ({ organizationId, id }) => {
            const row = await db().backupArtifact.findFirst({
                where: { id, run: { organizationId } },
                include: { run: { select: { policy: { select: { appId: true } } } } },
            });
            return backupOf(organizationId, row, row?.run.policy.appId);
        },
    },
    backupVerification: {
        load: async ({ organizationId, id }) => {
            const row = await db().backupVerification.findFirst({
                where: { id, artifact: { run: { organizationId } } },
                include: { artifact: { select: { run: { select: { policy: { select: { appId: true } } } } } } },
            });
            return backupOf(organizationId, row, row?.artifact.run.policy.appId);
        },
    },
    restoreRun: {
        load: async ({ organizationId, id }) => {
            const row = await db().restoreRun.findFirst({ where: { id, organizationId } });
            return backupOf(organizationId, row, row?.targetAppId);
        },
    },
    backupRun: {
        load: async ({ organizationId, id }) => {
            const row = await db().backupRun.findFirst({
                where: { id, organizationId },
                include: { policy: { select: { appId: true } } },
            });
            return backupOf(organizationId, row, row?.policy.appId);
        },
    },
    notificationWebhook: {
        load: async ({ organizationId, id }) =>
            own(await db().notificationWebhook.findFirst({ where: { id, organizationId } })),
    },
    gitConnection: {
        load: async ({ organizationId, id }) =>
            own(await db().gitConnection.findFirst({ where: { id, organizationId } })),
    },
    registryConnection: {
        load: async ({ organizationId, id }) =>
            own(await db().containerRegistryConnection.findFirst({ where: { id, organizationId } })),
    },
    storageConnection: {
        load: async ({ organizationId, id }) =>
            own(await db().objectStorageConnection.findFirst({ where: { id, organizationId, deletedAt: null } })),
    },
    /** Another member's key is not found, as a foreign one is. */
    restApiKey: {
        load: async ({ organizationId, userId, id }) =>
            own(await db().restApiKey.findFirst({ where: { id, organizationId, userId } })),
    },
    member: {
        load: async ({ organizationId, id }) => own(await db().member.findFirst({ where: { id, organizationId } })),
    },
    userGroup: {
        load: async ({ organizationId, id }) => own(await db().userGroup.findFirst({ where: { id, organizationId } })),
    },
    invitation: {
        load: async ({ organizationId, id }) => own(await db().invitation.findFirst({ where: { id, organizationId } })),
    },
    alert: {
        load: async ({ organizationId, id }) => {
            const row = await db().alert.findFirst({ where: { id, organizationId } });
            if (!row?.appId) return own(row);
            const app = await appIn(organizationId, row.appId);
            return app && { rows: { row }, subject: app.subject };
        },
    },
    variableRequest: {
        load: async ({ organizationId, id }) => {
            const variableRequest = await db().variableRequest.findFirst({ where: { id, organizationId } });
            if (!variableRequest) return null;
            const target = await variableRequestService.target(organizationId, {
                appId: variableRequest.appId ?? undefined,
                environmentId: variableRequest.environmentId,
            });
            const { appId, projectId, environmentId } = target;
            return { rows: { variableRequest }, subject: { appId: appId ?? undefined, projectId, environmentId } };
        },
    },
} satisfies { [K in ResourceKind]: Resolver<object> };

type Resolvers = typeof resolvers;

export type ResolvedOf<A extends Access> = A extends { kind: "resource"; resource: infer R extends ResourceKind }
    ? NonNullable<Awaited<ReturnType<Resolvers[R]["load"]>>>["rows"]
    : Record<never, never>;

/** A contract that names other parameters must be `inHandler`. */
export function consumedParams(access: Access): string[] {
    if (access.kind !== "resource") return [];
    const resolver: Resolver<object> = resolvers[access.resource];
    return [access.param, ...(resolver.consumes ?? [])];
}

export async function resolve(
    identity: RequesterIdentity,
    contract: Contract,
    params: Record<string, string>,
): Promise<{ rows: object; subject: Subject }> {
    const { access } = contract;
    if (access.kind !== "resource") return { rows: {}, subject: {} };
    const resolver: Resolver<object> = resolvers[access.resource];
    const { organizationId, userId } = identity.session;
    const found = await resolver.load({ organizationId, userId, identity, id: params[access.param] ?? "", params });
    if (!found) throw new ApiNotFoundException();
    return found;
}
