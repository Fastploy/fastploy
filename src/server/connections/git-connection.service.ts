import type { GitConnection } from "@prisma/client";
import { Agent, fetch } from "undici";
import { FormValidationException } from "@/shared/model/form-validation-exception.model";
import type { GitConnectionEditModel } from "@/shared/model/git-connection-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { assertGitCredentialDestination } from "../utils/git-url.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { publicAddressLookup } from "../utils/outbound-hostname.utils";

type GitCredentials = GitConnection & { token: string | null };

// The control plane connects only to addresses `publicAddressLookup` checked, never its own networks.
const dispatcher = new Agent({ connect: { lookup: publicAddressLookup } });

/**
 * Any token that can clone reaches it, so only a 401 means the token is wrong, expired or revoked; a 403, such as a
 * GitLab token without API scopes, still clones. A generic Git host is checked by the first App that uses the
 * connection.
 */
const TOKEN_CHECKS: Record<string, (host: string, token: string) => { url: string; headers: Record<string, string> }> =
    {
        GITHUB: (host, token) => ({
            url: host === "github.com" ? "https://api.github.com/user" : `https://${host}/api/v3/user`,
            headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        }),
        GITLAB: (host, token) => ({ url: `https://${host}/api/v4/user`, headers: { "private-token": token } }),
    };

const REFUSED: Record<string, string> = {
    GITHUB: "GitHub did not accept this token: it is wrong, expired or revoked. Create a token that can read the repositories' contents, and paste it again.",
    GITLAB: "GitLab did not accept this token: it is wrong, expired or revoked. Create a personal, project or group access token with read_repository, and paste it again.",
};

async function assertTokenAccepted(provider: string, host: string, token: string): Promise<void> {
    const check = TOKEN_CHECKS[provider]?.(host, token);
    if (!check) return;
    const name = provider === "GITHUB" ? "GitHub" : "GitLab";
    const response = await fetch(check.url, {
        headers: check.headers,
        redirect: "manual",
        dispatcher,
        signal: AbortSignal.timeout(10_000),
    }).catch(() => {
        throw new ServiceException(`${host} did not answer, so the token could not be checked. Check the host.`);
    });
    await response.body?.cancel();
    if (response.status === 401) throw new ServiceException(REFUSED[provider]);
    if (response.status === 404 || response.status >= 500 || (response.status >= 300 && response.status < 400))
        throw new ServiceException(
            `${host} did not answer as ${name} does (HTTP ${response.status}), so the token could not be checked. Check the host and the provider.`,
        );
}

class GitConnectionService {
    async getAll(organizationId: string): Promise<GitConnection[]> {
        const connections = await dataAccess.client.gitConnection.findMany({
            where: { organizationId },
            orderBy: { name: "asc" },
        });
        return connections.map((connection) => ({ ...connection, encryptedToken: null }));
    }

    async getCredentials(organizationId: string, id: string): Promise<GitCredentials> {
        const connection = await dataAccess.client.gitConnection.findFirstOrThrow({ where: { id, organizationId } });
        try {
            return {
                ...connection,
                token: connection.encryptedToken ? CryptoUtils.decrypt(connection.encryptedToken) : null,
            };
        } catch {
            throw new ServiceException("Couldn't read this Git Connection's token. Save it again.");
        }
    }

    async getCredentialsForRepository(organizationId: string, id: string, gitUrl: string): Promise<GitCredentials> {
        const connection = await this.getCredentials(organizationId, id);
        assertGitCredentialDestination(gitUrl, connection.host);
        return connection;
    }

    async save(organizationId: string, item: GitConnectionEditModel) {
        const existing = item.id && !item.token ? await this.getCredentials(organizationId, item.id) : undefined;
        // The saved token is never sent to a host it wasn't given for.
        if (existing?.token && existing.host !== item.host)
            throw new FormValidationException("Correct the highlighted fields.", {
                token: ["The host changed, so enter a token for it."],
            });
        const token = item.token || existing?.token;
        if (token) await assertTokenAccepted(item.provider, item.host, token);
        const data = {
            organizationId,
            name: item.name,
            provider: item.provider,
            host: item.host,
            username: item.username || null,
            encryptedToken: token ? CryptoUtils.encrypt(token) : null,
        };
        const connection = item.id
            ? await dataAccess.client.gitConnection.update({ where: { id: item.id, organizationId }, data })
            : await dataAccess.client.gitConnection.create({ data });
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "connections" });
        return connection;
    }

    async deleteById(organizationId: string, id: string) {
        const connection = await dataAccess.client.gitConnection.findFirst({
            where: { id, organizationId },
            select: {
                apps: { select: { name: true, environment: { select: { name: true } } }, orderBy: { name: "asc" } },
            },
        });
        if (!connection) throw new ServiceException("Git Connection not found.");
        if (connection.apps.length > 0) {
            const names = connection.apps.map((app) => `${app.name} (${app.environment.name})`).join(", ");
            throw new ServiceException(
                `Can't delete it while these Apps use it: ${names}. Give them another source first.`,
            );
        }
        await dataAccess.client.gitConnection.deleteMany({ where: { id, organizationId } });
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "connections" });
    }
}

const gitConnectionService = new GitConnectionService();
export default gitConnectionService;
