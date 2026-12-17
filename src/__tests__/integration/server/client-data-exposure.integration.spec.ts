import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import backupCatalogService from "@/server/backups/backup-catalog.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import computeService from "@/server/compute/compute.service";
import { ComputeRegistrationTokenUtils } from "@/server/compute/compute-registration-token.utils";
import securityActivityService from "@/server/compute/security-activity.service";
import serverAccessService from "@/server/compute/server-access.service";
import serverInstallProgressService from "@/server/compute/server-install-progress.service";
import serverSecurityService from "@/server/compute/server-security.service";
import trafficBlockingService from "@/server/compute/traffic-blocking.service";
import containerRegistryConnectionService from "@/server/connections/container-registry-connection.service";
import gitConnectionService from "@/server/connections/git-connection.service";
import objectStorageConnectionService from "@/server/connections/object-storage-connection.service";
import metricsHistoryService from "@/server/metrics/metrics-history.service";
import notificationService from "@/server/platform/notification.service";
import platformOperatorService from "@/server/platform/platform-operator.service";
import tokenIssuerService from "@/server/platform/token-issuer.service";
import environmentService from "@/server/projects/environment.service";
import projectService from "@/server/projects/project.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import type { PlatformSession } from "@/shared/model/platform-session.model";

/**
 * Every secret, hash and ciphertext column is seeded with a marker, then every read that feeds a page,
 * stream or the REST API is serialized the way it crosses to a client. A marker in the
 * output means a secret column reached a browser or API client.
 */
const MARKER = "LEAK-";
const serialize = (value: unknown) =>
    JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));

describe("client-facing reads", () => {
    createPrismaTestContext("client-data-exposure");
    // A setup code's hash, which the Add Server dialog's progress looks the code up by, is keyed by the auth secret.
    beforeEach(() => vi.stubEnv("BETTER_AUTH_SECRET", "client-data-exposure-secret"));
    afterEach(() => vi.unstubAllEnvs());

    async function seed() {
        const { organization, compute } = await createTestOrganizationAndCompute("exposure");
        const { client } = dataAccess;
        await client.compute.update({ where: { id: compute.id }, data: { agentCredentialHash: `${MARKER}agent` } });
        const { project, environment } = await createTestProjectAndEnvironment("Exposure", organization.id, compute.id);
        const secrets = {
            gitToken: `${MARKER}git-token`,
            containerRegistryPassword: `${MARKER}registry-password`,
            dockerBuildArgs: `${MARKER}build-args`,
            encryptedVariables: `${MARKER}variables`,
            encryptedPreviewVariables: `${MARKER}preview-variables`,
            deployHookIdHash: `${MARKER}webhook`,
            vaultDigest: `${MARKER}vault-digest`,
        };
        const app = await client.app.create({
            data: { name: "api", projectId: project.id, environmentId: environment.id, ...secrets },
        });
        await client.appFileMount.create({
            data: { appId: app.id, containerMountPath: "/etc/app.conf", content: `${MARKER}file` },
        });
        await client.appBasicAuth.create({ data: { appId: app.id, username: "admin", password: `${MARKER}basic` } });
        // Every App has its own Webhook ID hash.
        const owner = await client.app.create({
            data: {
                name: "files",
                projectId: project.id,
                environmentId: environment.id,
                ...secrets,
                deployHookIdHash: `${MARKER}webhook-files`,
            },
        });
        await client.appVolume.create({
            data: {
                appId: owner.id,
                containerMountPath: "/data",
                size: 1024,
                sharedAccess: true,
                shareWithOtherApps: true,
            },
        });
        const storage = await client.objectStorageConnection.create({
            data: {
                organizationId: organization.id,
                name: "Backups",
                bucketName: "backups",
                endpoint: "https://s3.example.test",
                region: "eu",
                encryptedAccessKeyId: `${MARKER}s3-key`,
                encryptedSecretKey: `${MARKER}s3-secret`,
            },
        });
        await client.backupPolicy.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "Nightly",
                kind: "DATABASE_LOGICAL",
                schedule: "0 1 * * *",
                encryptedRecoveryKey: `${MARKER}recovery-key`,
            },
        });
        await client.gitConnection.create({
            data: {
                organizationId: organization.id,
                name: "Git",
                host: "git.example.test",
                encryptedToken: `${MARKER}git`,
            },
        });
        await client.containerRegistryConnection.create({
            data: {
                organizationId: organization.id,
                name: "Registry",
                registryHost: "registry.example.test",
                encryptedPassword: `${MARKER}registry`,
            },
        });
        // Decrypted for the URL's hint, so these hold real ciphertext of values with the marker.
        await client.notificationWebhook.create({
            data: {
                organizationId: organization.id,
                name: "Slack",
                url: CryptoUtils.encrypt(`https://hooks.slack.com/services/${MARKER}path/abcd`),
                signingSecret: CryptoUtils.encrypt(`whsec_${MARKER}signing`),
                events: ["alerts"],
            },
        });
        await client.platformAuditEvent.create({
            data: {
                action: "security.test",
                targetType: "TEST",
                userAgent: `${MARKER}user-agent`,
                metadata: { email: `${MARKER}audit-metadata` },
            },
        });
        await client.tokenSigningKey.create({
            data: {
                kid: "kid-1",
                encryptedPrivateKey: `${MARKER}private-key`,
            },
        });
        const setupCodeValue = ComputeRegistrationTokenUtils.generate();
        const setupCode = await client.computeRegistrationToken.create({
            data: {
                computeId: compute.id,
                tokenHash: ComputeRegistrationTokenUtils.hash(setupCodeValue),
                expiresAt: new Date(),
            },
        });
        const node = await client.computeNode.create({
            data: {
                computeId: compute.id,
                name: "server-1",
                privateIp: "10.0.0.1",
                networkInterface: "eth1",
                status: "ACTIVE",
                agentCredentialHash: `${MARKER}node-agent`,
                enrollmentTokenId: setupCode.id,
            },
        });
        await client.serverInstallation.create({
            data: {
                id: setupCode.id,
                computeId: compute.id,
                steps: { create: { step: "enroll", state: "SUCCEEDED", updatedAt: new Date() } },
            },
        });
        await client.serverSecurityReport.create({
            data: {
                nodeId: node.id,
                facts: securityReportAsJson(cleanSecurityReport()),
                collectedAt: new Date(),
                receivedAt: new Date(),
            },
        });
        await client.computeCredential.create({
            data: {
                computeId: compute.id,
                serverId: node.id,
                consumer: "REGISTRY",
                subject: "registry",
                prefix: `organizations/${organization.id}/computes/${compute.id}/registry/`,
                scoping: "R2",
                encryptedCredential: `${MARKER}storage-credential`,
            },
        });
        await securityActivityService.record({
            computeId: compute.id,
            server: node,
            actor: { type: "USER", userId: "user-1", email: "owner@example.com" },
            action: "security.test",
            summary: "Rotated something",
            details: { token: `${MARKER}activity-token`, nested: { password: `${MARKER}activity-password` } },
        });
        return {
            organizationId: organization.id,
            projectId: project.id,
            appId: app.id,
            computeId: compute.id,
            setupCodeValue,
        };
    }

    it("never serializes a secret, hash or ciphertext column", async () => {
        const { organizationId, projectId, appId, computeId, setupCodeValue } = await seed();
        const operator = { userId: "operator", role: "platform_owner" } as PlatformSession;

        const reads: Record<string, unknown> = {
            environments: await environmentService.getAllForProject(organizationId, projectId),
            computes: await computeService.getAllForOrganization(organizationId),
            projects: await projectService.getAll(organizationId),
            // What the Projects' cards send; the preview's variables stay on the server.
            projectCards: Object.fromEntries(
                (await projectService.getCardFacts(organizationId, [appId], new Set())).facts,
            ),
            app: await appService.getExtendedById(appId),
            cachedApp: await appService.getExtendedById(appId),
            ownedApp: await appService.getExtendedByIdForOrganization(organizationId, appId),
            projectApps: await appService.getAllAppsByProjectID(projectId),
            organizationApps: await appService.getAllForOrganization(organizationId),
            shareableVolumes: await appService.getShareableVolumesByEnvironmentId(
                (await appService.getById(appId)).environmentId,
                appId,
            ),
            appBackups: await backupPolicyService.getForApp(organizationId, appId),
            backupRows: await backupCatalogService.getRows(organizationId),
            storageConnections: await objectStorageConnectionService.getAll(organizationId),
            gitConnections: await gitConnectionService.getAll(organizationId),
            registryConnections: await containerRegistryConnectionService.getAll(organizationId),
            auditEvents: await platformOperatorService.listAuditEvents(operator),
            operatorComputes: await platformOperatorService.listComputes(operator),
            jwks: await tokenIssuerService.jwks(),
            computeSecurity: await serverSecurityService.getComputeSecurity(computeId),
            serverAccess: await serverAccessService.getView(computeId),
            securityActivity: await securityActivityService.list(computeId),
            serverInstall: await serverInstallProgressService.installOf(computeId, setupCodeValue),
            trafficBlocking: await trafficBlockingService.getView(computeId, { address: null, country: null }),
            notificationWebhooks: await notificationService.listWebhooks(organizationId),
            appMetrics: await metricsHistoryService.appSeries(appId, "1h"),
            deploymentMarkers: await metricsHistoryService.deploymentMarkers(appId, "1h"),
            serverMetrics: await metricsHistoryService.serverSeries([computeId], "1h"),
        };

        for (const [name, value] of Object.entries(reads)) {
            expect(serialize(value), name).not.toContain(MARKER);
        }
        // The reads still return their rows, so an empty result cannot pass for a safe one.
        expect(reads.projectApps).toHaveLength(2);
        expect(reads.computeSecurity).toMatchObject({ servers: [expect.objectContaining({ status: "REPORTED" })] });
        expect(reads.securityActivity).toEqual([expect.objectContaining({ summary: "Rotated something" })]);
        expect(reads.serverInstall).toEqual({
            steps: [{ step: "enroll", state: "SUCCEEDED", detail: null }],
            serverName: "server-1",
        });
        expect(reads.shareableVolumes).toEqual([expect.objectContaining({ app: { name: "files" } })]);
        expect(reads.appBackups).toEqual([
            expect.objectContaining({ storageConnectionId: expect.any(String), lastRun: null }),
        ]);
        expect(reads.environments).toEqual([expect.not.objectContaining({ apps: expect.anything() })]);
        expect(reads.notificationWebhooks).toEqual([
            {
                id: expect.any(String),
                name: "Slack",
                hint: "hooks.slack.com ···abcd",
                events: ["alerts"],
                environmentIds: [],
            },
        ]);
    });
});
