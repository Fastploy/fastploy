import type { Prisma, PrismaClient } from "@prisma/client";
import { createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import type { OrganizationIds } from "./matrix.utils";

export const PASSWORD = "a-long-enough-password-1234";

const SEALED = { encryptedSourceYaml: "x", encryptedEnvFile: "x", encryptedSpec: "x", sourceContentHash: "x" };

async function seedStack(db: PrismaClient, organizationId: string, at: { projectId: string; environmentId: string }) {
    const stack = await db.stack.create({ data: { name: "shop", organizationId, ...at } });
    const draft = await db.stackDraft.create({ data: { stackId: stack.id, issuesJson: [], ...SEALED } });
    const release = await db.stackRelease.create({
        data: { stackId: stack.id, draftId: draft.id, version: 1, ...SEALED },
    });
    const deployment = await db.stackDeployment.create({ data: { stackId: stack.id, releaseId: release.id } });
    return { stackId: stack.id, planId: draft.id, stackDeploymentId: deployment.id };
}

/**
 * An App's children the path names: a Deployment with its Build, a Volume, a cron job and its run, a Backup and
 * a Restore of it, a port, a TCP/UDP port and a login.
 */
async function seedChildren(db: PrismaClient, organizationId: string, computeId: string, appId: string) {
    const deployment = await db.appDeployment.create({
        // A Build's name is unique to its Organization here, so another Organization's owner names one they lack.
        data: { id: crypto.randomUUID(), appId, forceBuild: false, trigger: "api", buildJobName: `build-${appId}` },
    });
    const volume = await db.appVolume.create({
        data: { appId, containerMountPath: "/data", size: 1024, sharedAccess: false, shareWithOtherApps: false },
    });
    const server = await db.computeNode.create({
        data: {
            computeId,
            name: `server-${appId}`,
            status: "ACTIVE",
            privateIp: "10.0.0.9",
            networkInterface: "eth0",
            agentCredentialHash: `hash-${appId}`,
        },
    });
    const snapshot = await db.volumeSnapshot.create({
        data: {
            name: `${volume.handle}.s-1`,
            volumeId: volume.id,
            handle: volume.handle,
            serverId: server.id,
            kind: "RESTORE_POINT",
            state: "READY",
        },
    });
    await db.appCronJob.create({ data: { appId, name: "nightly", schedule: "0 3 * * *", command: "ls" } });
    const run = await db.appJobRun.create({
        data: {
            appId,
            trigger: "PERSON",
            command: "ls",
            status: "SUCCEEDED",
            startedAt: new Date(),
        },
    });
    const storage = await db.objectStorageConnection.create({
        data: {
            organizationId,
            name: "Bucket",
            bucketName: "b",
            endpoint: "https://s3.example.com",
            region: "eu",
            encryptedAccessKeyId: "x",
            encryptedSecretKey: "x",
        },
    });
    const policy = await db.backupPolicy.create({
        data: {
            organizationId,
            computeId,
            appId,
            storageConnectionId: storage.id,
            name: "nightly",
            kind: "POSTGRES_LOGICAL",
            schedule: "0 3 * * *",
            encryptedRecoveryKey: "x",
        },
    });
    const backup = await db.backupRun.create({ data: { organizationId, computeId, policyId: policy.id } });
    const artifact = await db.backupArtifact.create({ data: { runId: backup.id, kind: "POSTGRES_LOGICAL" } });
    const restore = await db.restoreRun.create({
        data: { organizationId, computeId, artifactId: artifact.id, targetAppId: appId },
    });
    const returned = await db.returnedVolume.create({
        data: {
            handle: crypto.randomUUID(),
            serverId: server.id,
            appId,
            appName: "web",
            mountPath: "/data",
            sizeBytes: 1024,
        },
    });
    const domain = await db.domain.create({ data: { organizationId, name: `${organizationId}.example.com` } });
    const appDomain = await db.appDomain.create({
        data: { appId, domainId: domain.id, hostname: `web.${domain.name}`, port: 80 },
    });
    const verification = await db.backupVerification.create({ data: { artifactId: artifact.id, status: "COMPLETED" } });
    const port = await db.appPort.create({ data: { appId, port: 3000 } });
    const exposure = await db.appPublicPort.create({ data: { appId, computeId, port: 25565, publicPort: 30565 } });
    const login = await db.appBasicAuth.create({ data: { appId, username: "ada", password: "x" } });
    return {
        deploymentId: deployment.id,
        runId: run.id,
        backupId: backup.id,
        restoreId: restore.id,
        buildName: deployment.buildJobName ?? "",
        volumeId: volume.id,
        snapshotId: snapshot.id,
        returnedHandle: returned.handle,
        domainId: domain.id,
        appDomainId: appDomain.id,
        policyId: policy.id,
        recoveryPointId: artifact.id,
        verificationId: verification.id,
        portId: port.id,
        appPublicPortId: exposure.id,
        basicAuthId: login.id,
    };
}

/** A second App of Project A with its own Deployment, run and cron job, which App A's paths must not reach. */
export async function seedOtherApp(db: PrismaClient, ids: OrganizationIds) {
    const app = await db.app.create({
        data: { name: "api", projectId: ids.projectId, environmentId: ids.environmentId },
    });
    const deployment = await db.appDeployment.create({
        data: { id: crypto.randomUUID(), appId: app.id, forceBuild: false, trigger: "api" },
    });
    await db.appCronJob.create({ data: { appId: app.id, name: "weekly", schedule: "0 3 * * 1", command: "ls" } });
    const run = await db.appJobRun.create({
        data: {
            appId: app.id,
            trigger: "PERSON",
            command: "ls",
            status: "SUCCEEDED",
            startedAt: new Date(),
        },
    });
    return { deploymentId: deployment.id, runId: run.id, jobName: "weekly" };
}

/** One Organization with one of each resource the contracts name, in Project A, and an empty Project B. */
export async function seedOrganization(db: PrismaClient, label: string) {
    const { user, organization } = await userService.registerUser(`owner-${label}@example.com`, PASSWORD, {
        emailVerified: true,
    });
    const organizationId = organization.id;
    const compute = await db.compute.create({ data: { organizationId, name: "Compute", status: "READY" } });
    const { project, environment } = await createTestProjectAndEnvironment("Shop", organizationId, compute.id);
    const other = await createTestProjectAndEnvironment("Blog", organizationId, compute.id);
    const at = { projectId: project.id, environmentId: environment.id };
    // A second Environment of Project A, which an Environment-limited key reaches instead of Production.
    const staging = await db.environment.create({
        data: {
            id: crypto.randomUUID(),
            organizationId,
            projectId: project.id,
            computeId: compute.id,
            name: "Staging",
            slug: "staging",
            type: "STAGING",
            protected: false,
        },
    });
    const app = await db.app.create({ data: { name: "web", ...at } });
    const variableRequest = await db.variableRequest.create({
        data: {
            organizationId,
            environmentId: environment.id,
            appId: app.id,
            names: ["STRIPE_KEY"],
            expiresAt: new Date(Date.now() + 3_600_000),
        },
    });
    const ids: OrganizationIds = {
        organizationId,
        computeId: compute.id,
        ...at,
        appId: app.id,
        ...(await seedStack(db, organizationId, at)),
        variableRequestId: variableRequest.id,
        ...(await seedChildren(db, organizationId, compute.id, app.id)),
        otherProjectId: other.project.id,
        otherEnvironmentId: staging.id,
        ...(await seedSettings(db, organizationId, user.id)),
    };
    return { ids, owner: user };
}

/** What Settings names by ID: the owner's own key and membership, the Member group, an invitation, credentials. */
async function seedSettings(db: PrismaClient, organizationId: string, ownerId: string) {
    const ofOrganization = { organizationId };
    await restApiKeyService.create(ownerId, organizationId, { name: "settings" });
    const [key, member, group, invitation, webhook, git, registry, storage] = await Promise.all([
        db.restApiKey.findFirstOrThrow({ where: { userId: ownerId, organizationId, name: "settings" } }),
        db.member.findFirstOrThrow({ where: { userId: ownerId, organizationId } }),
        db.userGroup.findFirstOrThrow({ where: { organizationId, everyProject: true } }),
        db.invitation.create({
            data: {
                id: crypto.randomUUID(),
                organizationId,
                email: "invited@example.com",
                role: "member",
                inviterId: ownerId,
                expiresAt: new Date(Date.now() + 86_400_000),
                createdAt: new Date(),
            },
        }),
        db.notificationWebhook.create({
            data: {
                ...ofOrganization,
                name: "Ops",
                url: "https://hooks.example.com/x",
                signingSecret: "whsec_x",
                events: ["alerts"],
            },
        }),
        db.gitConnection.create({
            data: { ...ofOrganization, name: "GitLab", provider: "GITLAB", host: "gitlab.com" },
        }),
        db.containerRegistryConnection.create({
            data: { ...ofOrganization, name: "GHCR", provider: "GHCR", registryHost: "ghcr.io" },
        }),
        db.objectStorageConnection.create({
            data: {
                ...ofOrganization,
                name: "Backups",
                bucketName: "backups",
                endpoint: "https://s3.example.com",
                region: "eu-1",
                encryptedAccessKeyId: "x",
                encryptedSecretKey: "x",
            },
        }),
    ]);
    return {
        restApiKeyId: key.id,
        memberId: member.id,
        userGroupId: group.id,
        invitationId: invitation.id,
        notificationWebhookId: webhook.id,
        gitConnectionId: git.id,
        registryConnectionId: registry.id,
        storageConnectionId: storage.id,
    };
}

/** The groups the personas belong to, beside the built-in Member group. */
export async function seedGroups(db: PrismaClient, ids: OrganizationIds) {
    const organizationId = ids.organizationId;
    const member = await db.userGroup.findFirstOrThrow({ where: { organizationId, everyProject: true } });
    const group = (
        name: string,
        canAccessBackups: boolean,
        permission: Prisma.RoleProjectPermissionUncheckedCreateWithoutUserGroupInput,
    ) =>
        db.userGroup.create({
            data: { organizationId, name, canAccessBackups, roleProjectPermissions: { create: [permission] } },
        });
    const projectReader = await group("Readers", false, { projectId: ids.projectId, readApps: true });
    const otherProjectReader = await group("Blog readers", false, { projectId: ids.otherProjectId, readApps: true });
    const oneAppReader = await group("Web readers", false, {
        projectId: ids.projectId,
        roleAppPermissions: { create: [{ appId: ids.appId, permission: "READ" }] },
    });
    const backupsGroup = await group("Backups", true, { projectId: ids.projectId, readApps: true, writeApps: true });
    const backupsReader = await group("Backup readers", true, { projectId: ids.projectId, readApps: true });
    const appManager = await group("App managers", false, {
        projectId: ids.projectId,
        readApps: true,
        writeApps: true,
        createApps: true,
        deleteApps: true,
    });
    return {
        member: member.id,
        projectReader: projectReader.id,
        otherProjectReader: otherProjectReader.id,
        oneAppReader: oneAppReader.id,
        backupsGroup: backupsGroup.id,
        backupsReader: backupsReader.id,
        appManager: appManager.id,
    };
}

/** The owner's REST API keys with limits: a role below FULL, or Project B or Environment B only. */
export async function seedLimitedKeys(ownerId: string, ids: OrganizationIds) {
    const key = (name: string, options: object) =>
        restApiKeyService.create(ownerId, ids.organizationId, { name, ...options });
    return {
        readKey: await key("read", { role: "READ" }),
        deployKey: await key("deploy", { role: "DEPLOY" }),
        otherProjectKey: await key("blog", { projectIds: [ids.otherProjectId] }),
        otherEnvironmentKey: await key("blog-env", { environmentIds: [ids.otherEnvironmentId] }),
    };
}
