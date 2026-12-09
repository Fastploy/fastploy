import { bind } from "@/api/bind";
import maintenanceService from "@/server/compute/maintenance.service";
import { parseOperationsCursor, serializeOperationsCursor } from "@/server/platform/operations-page.utils";
import paramService, { ParamService } from "@/server/platform/param.service";
import platformBootstrapService from "@/server/platform/platform-bootstrap.service";
import platformOperatorService from "@/server/platform/platform-operator.service";
import upstreamReleaseService from "@/server/platform/upstream-release.service";
import { agentPrompt } from "@/server/platform/upstream-release.utils";
import { operatorContracts } from "@/shared/contracts/app/operator";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";

type Operations = Awaited<ReturnType<typeof platformOperatorService.listOperations>>["page"];

function restoreTargetName(run: Operations["restoreRuns"][number]) {
    if (run.targetApp) return run.targetApp.name;
    if (run.targetVolume) return `${run.targetVolume.app.name} · ${run.targetVolume.containerMountPath}`;
    return "Deleted target";
}

function operationRows(operations: Operations, names: Map<string, string>) {
    const organizationOf = (organizationId: string) => names.get(organizationId) ?? organizationId;
    return [
        ...operations.appDeployments.map((item) => ({
            id: item.id,
            kind: "Deployment",
            resource: item.app.name,
            resourceId: item.appId,
            organization: item.app.project.organization.name,
            status: item.status,
            errorMessage: item.errorMessage,
            trigger: item.trigger.toUpperCase(),
            createdAt: item.createdAt,
        })),
        ...operations.stackDeployments.map((item) => ({
            id: item.id,
            kind: "Stack deployment",
            resource: item.stack.name,
            resourceId: item.stackId,
            organization: organizationOf(item.stack.organizationId),
            status: item.status,
            errorMessage: item.errorMessage,
            trigger: item.trigger,
            createdAt: item.createdAt,
        })),
        ...operations.backupRuns.map((item) => ({
            id: item.id,
            kind: "Backup",
            resource: item.policy.app ? `${item.policy.app.name} · ${item.policy.name}` : item.policy.name,
            resourceId: item.id,
            organization: item.organization.name,
            status: item.status,
            errorMessage: item.errorMessage,
            trigger: item.trigger,
            createdAt: item.createdAt,
        })),
        ...operations.restoreRuns.map((item) => ({
            id: item.id,
            kind: "Restore",
            resource: restoreTargetName(item),
            resourceId: item.targetAppId ?? item.targetVolumeId ?? item.id,
            organization: item.organization.name,
            status: item.status,
            errorMessage: item.errorMessage,
            trigger: item.recoveryMode,
            createdAt: item.createdAt,
        })),
        ...operations.lifecycleOperations.map((item) => ({
            id: item.id,
            kind: "Stack action",
            resource: item.stack.name,
            resourceId: item.stackId,
            organization: organizationOf(item.stack.organizationId),
            status: item.status,
            errorMessage: item.errorMessage,
            trigger: item.type,
            createdAt: item.createdAt,
        })),
    ].sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
}

async function dependencies(session: Parameters<typeof upstreamReleaseService.getOverview>[0]) {
    const overview = await upstreamReleaseService.getOverview(session);
    return overview.map((dependency) =>
        "error" in dependency
            ? dependency
            : { ...dependency, agentPrompt: dependency.newer.length ? agentPrompt(dependency) : null },
    );
}

export const operatorRoutes = [
    bind(operatorContracts.getOperatorOverview, ({ operator }) => platformOperatorService.getOverview(operator)),
    bind(operatorContracts.listOperatorOrganizations, async ({ operator }) =>
        (await platformOperatorService.listOrganizations(operator)).map(({ _count, ...item }) => ({
            ...item,
            members: _count.members,
            computes: _count.compute,
            projects: _count.projects,
        })),
    ),
    bind(operatorContracts.getOperatorOrganization, async ({ operator, params }) => {
        const organization = await platformOperatorService.getOrganization(operator, params.organizationId);
        if (!organization) throw new ApiNotFoundException();
        const { _count, members, ...rest } = organization;
        return {
            ...rest,
            counts: _count,
            members: members.map(({ id, role, createdAt, user }) => ({
                id,
                role,
                createdAt,
                user: { id: user.id, name: user.name, email: user.email, sessions: user._count.sessions },
            })),
        };
    }),
    bind(operatorContracts.listOperatorUsers, async ({ operator }) =>
        (await platformOperatorService.listUsers(operator)).map(({ _count, ...item }) => ({
            ...item,
            memberships: _count.members,
            sessions: _count.sessions,
        })),
    ),
    bind(operatorContracts.getOperatorUser, async ({ operator, params }) => {
        const user = await platformOperatorService.getUser(operator, params.userId);
        if (!user) throw new ApiNotFoundException();
        return user;
    }),
    bind(operatorContracts.listOperatorComputes, async ({ operator }) => {
        const computes = await platformOperatorService.listComputes(operator);
        return computes.map((item) => ({
            id: item.id,
            name: item.name,
            organizationName: item.organization.name,
            status: item.status,
            nodes: item._count.nodes,
            environments: item._count.environments,
            agentLastSeenAt: item.agentLastSeenAt,
            createdAt: item.createdAt,
        }));
    }),
    bind(operatorContracts.listOperatorOperations, async ({ operator, query }) => {
        const [{ page, nextCursor }, organizations] = await Promise.all([
            platformOperatorService.listOperations(operator, parseOperationsCursor(query.before)),
            platformOperatorService.listOrganizations(operator),
        ]);
        return {
            rows: operationRows(page, new Map(organizations.map((item) => [item.id, item.name]))),
            nextCursor: nextCursor ? serializeOperationsCursor(nextCursor) : null,
        };
    }),
    bind(operatorContracts.listOperatorAudit, ({ operator }) => platformOperatorService.listAuditEvents(operator)),
    bind(operatorContracts.getOperatorHealth, ({ operator }) => platformOperatorService.getHealth(operator)),
    bind(operatorContracts.getOperatorTeam, async ({ operator }) => {
        const { members, invitations } = await platformOperatorService.listPlatformTeam(operator);
        return {
            members: members.map(({ _count, ...item }) => ({ ...item, sessions: _count.sessions })),
            invitations,
        };
    }),
    bind(operatorContracts.getOperatorMaintenance, async ({ operator }) => {
        const [organizations, updates] = await Promise.all([
            platformOperatorService.listOrganizations(operator),
            maintenanceService.getView(),
        ]);
        return { updates, organizations: organizations.map(({ id, name }) => ({ id, name })) };
    }),
    bind(operatorContracts.listOperatorDependencies, ({ operator }) => dependencies(operator)),
    bind(operatorContracts.getOperatorSettings, async () => ({
        openApiEnabled: (await paramService.getBoolean(ParamService.API_OPEN_API_SPEC_ENABLED)) ?? false,
    })),
    bind(operatorContracts.getPlatformClaim, async () => ({
        claimed: (await platformBootstrapService.getStatus()).claimed,
    })),
];
