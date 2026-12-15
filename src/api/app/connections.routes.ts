import { bind } from "@/api/bind";
import { githubCallbackPath } from "@/api/raw/github-callback";
import computeCredentialsService from "@/server/compute/compute-credentials.service";
import computeStorageService from "@/server/compute/compute-storage.service";
import s3Service from "@/server/connections/aws-s3.service";
import containerRegistryConnectionService from "@/server/connections/container-registry-connection.service";
import gitConnectionService from "@/server/connections/git-connection.service";
import githubAppService from "@/server/connections/github-app.service";
import objectStorageConnectionService, {
    type ObjectStorageCredentials,
} from "@/server/connections/object-storage-connection.service";
import r2StorageService from "@/server/connections/r2-storage.service";
import imagePullService from "@/server/deployments/image-pull.service";
import { assertPublicHostname, assertSafeOutboundHostname } from "@/server/utils/outbound-hostname.utils";
import { getPublicOrigin } from "@/server/utils/public-origin.utils";
import { connectionContracts } from "@/shared/contracts/app/connections";
import type { ObjectStorageConnectionEditModel } from "@/shared/model/object-storage-connection-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { CatchUtils } from "@/shared/utils/catch.utils";

const urlOf = (host: string) => new URL(host.includes("://") ? host : `https://${host}`);

function endpointUrl(endpoint: string) {
    const url = endpoint.includes("://") ? endpoint : `https://${endpoint}`;
    if (!URL.canParse(url))
        throw new ServiceException(
            "Enter the endpoint as a hostname or URL, like https://s3.eu-central-1.amazonaws.com.",
        );
    return new URL(url);
}

/** Keys left empty keep the saved ones; new keys reach Compute's copies, so revoking the old ones breaks nothing. */
async function saveStorageConnection(organizationId: string, input: ObjectStorageConnectionEditModel) {
    const url = endpointUrl(input.endpoint);
    // The control plane tests the connection itself, so the endpoint must be public.
    assertPublicHostname(url.hostname);
    const existing = input.id
        ? await objectStorageConnectionService.getCredentials(organizationId, input.id)
        : undefined;
    const credentials = {
        ...input,
        endpoint: url.origin,
        accessKeyId: input.accessKeyId || existing?.accessKeyId || "",
        secretKey: input.secretKey || existing?.secretKey || "",
    };
    if (!credentials.accessKeyId || !credentials.secretKey)
        throw new ServiceException("Access key and secret key are required.");
    await s3Service.testConnection(credentials as ObjectStorageCredentials);
    // Each consumer gets a credential for its own folder, which Amazon S3 and a named role mint through STS.
    await computeStorageService.checkScoping(
        {
            bucketName: credentials.bucketName,
            endpoint: credentials.endpoint,
            region: credentials.region,
            usePathStyle: credentials.usePathStyle ?? true,
            roleArn: credentials.roleArn || null,
        },
        { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretKey },
    );
    await objectStorageConnectionService.save(organizationId, {
        ...credentials,
        accessKeyId: input.accessKeyId,
        secretKey: input.secretKey,
    });
    // A registry and a WAL stream read their credential from a file, so each takes the new one without restarting.
    CatchUtils.detach(computeCredentialsService.renew({ organizationId }), "[Credentials] Renewal after a save failed");
    // Keys pasted in place of an R2 API token Fastploy created leave that token unused, so it goes.
    if (!existing?.cloudflareTokenAccountId || !input.accessKeyId || input.accessKeyId === existing.accessKeyId)
        return {};
    const warning = await r2StorageService.deleteCreatedToken(organizationId, existing.bucketName, {
        accountId: existing.cloudflareTokenAccountId,
        tokenId: existing.accessKeyId,
    });
    return warning ? { message: `Storage Connection saved. ${warning}` } : {};
}

export const connectionRoutes = [
    bind(connectionContracts.saveGitConnection, async ({ identity: { session }, body }) => {
        const host = body.host.includes("://") ? body.host : `https://${body.host}`;
        if (!URL.canParse(host)) throw new ServiceException("Enter the Git host as a hostname, like github.com.");
        const url = new URL(host);
        // The control plane lists branches and reads commits from this host itself.
        assertPublicHostname(url.hostname);
        await gitConnectionService.save(session.organizationId, { ...body, host: url.host });
        return undefined;
    }),
    bind(connectionContracts.deleteGitConnection, async ({ identity: { session }, params }) => {
        await gitConnectionService.deleteById(session.organizationId, params.connectionId);
        return undefined;
    }),
    bind(connectionContracts.getGitHubInstallUrl, async ({ identity: { session }, request }) => ({
        url: await githubAppService.createConnectUrl(
            session.organizationId,
            session.userId,
            `${getPublicOrigin(request.url)}${githubCallbackPath}`,
        ),
    })),
    bind(connectionContracts.saveRegistryConnection, async ({ identity: { session }, body }) => {
        await assertSafeOutboundHostname(urlOf(body.registryHost).hostname);
        const { connection, message } = await containerRegistryConnectionService.save(session.organizationId, body);
        const { id, name, provider, registryHost, createdAt } = connection;
        return { message, connection: { id, name, provider, registryHost, createdAt } };
    }),
    bind(connectionContracts.deleteRegistryConnection, async ({ identity: { session }, params }) => {
        await containerRegistryConnectionService.deleteById(session.organizationId, params.connectionId);
        return undefined;
    }),
    bind(connectionContracts.listRegistryConnectionChoices, async ({ identity: { session } }) =>
        containerRegistryConnectionService.getAll(session.organizationId),
    ),
    bind(connectionContracts.listRegistryRepositories, ({ identity: { session }, query }) =>
        containerRegistryConnectionService.listRepositories(session.organizationId, query.connectionId),
    ),
    bind(connectionContracts.listImageTags, ({ identity: { session }, query }) =>
        imagePullService.listTags(session.organizationId, query.image, query.connectionId ?? null),
    ),
    bind(connectionContracts.inspectImage, ({ identity: { session }, query }) =>
        imagePullService.inspect(session.organizationId, query.image, query.connectionId ?? null),
    ),
    bind(connectionContracts.saveStorageConnection, ({ identity: { session }, body }) =>
        saveStorageConnection(session.organizationId, body),
    ),
    bind(connectionContracts.deleteStorageConnection, ({ identity: { session }, params }) =>
        r2StorageService.deleteConnection(session.organizationId, params.connectionId),
    ),
    bind(connectionContracts.createR2Bucket, ({ identity: { session }, body }) =>
        r2StorageService.createBucket(session.organizationId, body.accountId, body.bucketName),
    ),
    bind(connectionContracts.saveR2StorageConnection, async ({ identity: { session }, body }) => {
        await r2StorageService.saveConnection(session.organizationId, body);
        return undefined;
    }),
];
