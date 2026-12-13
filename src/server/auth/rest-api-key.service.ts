import crypto from "node:crypto";
import { Prisma, type RestApiKey } from "@prisma/client";
import { dateFormat } from "@/shared/format/date";
import type { RestApiKeyMetadata } from "@/shared/model/rest-api-key.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import type { KeyRole } from "../utils/shared-authorization.utils";

const API_KEY_HMAC_PREFIX = "api-key:";

function hashApiKey(rawApiKey: string) {
    const secret = process.env.BETTER_AUTH_SECRET;
    if (!secret) {
        throw new Error("BETTER_AUTH_SECRET environment variable is not set.");
    }
    return crypto.createHmac("sha256", secret).update(`${API_KEY_HMAC_PREFIX}${rawApiKey}`).digest("hex");
}

/** Renewal waits until 60 days remain, to write rarely. */
const CLI_KEY_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const CLI_KEY_RENEW_BELOW_MS = 60 * 24 * 60 * 60 * 1000;
const LAST_USE_PRECISION_MS = 60 * 60 * 1000;
const USER_AGENT_MAX_LENGTH = 200;

type RestApiKeyOptions = {
    name: string;
    expiresAt?: Date | null;
    role?: KeyRole;
    projectIds?: string[];
    environmentIds?: string[];
    source?: "SETTINGS" | "CLI";
};

class RestApiKeyService {
    async listByUserId(userId: string, organizationId: string): Promise<RestApiKeyMetadata[]> {
        return dataAccess.client.restApiKey.findMany({
            where: { userId, organizationId },
            orderBy: { createdAt: "desc" },
            select: restApiKeyMetadataSelect,
        });
    }

    /** Returns the key's only readable copy. A key limited to Environments also reaches their Projects. */
    async create(userId: string, organizationId: string, options: RestApiKeyOptions) {
        const rawApiKey = crypto.randomBytes(48).toString("base64url");
        const keyHash = hashApiKey(rawApiKey);
        const scope = await this.validScope(organizationId, options.projectIds ?? [], options.environmentIds ?? []);

        try {
            await dataAccess.client.restApiKey.create({
                data: {
                    userId,
                    organizationId,
                    name: options.name,
                    keyHash,
                    expiresAt: options.expiresAt ?? null,
                    role: options.role ?? "FULL",
                    source: options.source ?? "SETTINGS",
                    ...scope,
                },
            });
        } catch (error: unknown) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                throw new ServiceException("An API key with this name already exists.");
            }
            throw error;
        }

        return rawApiKey;
    }

    /**
     * Signing in again on the same computer replaces its previous key; a Settings key with the same name is kept, and
     * the new one gets a dated name.
     */
    async createForCli(userId: string, organizationId: string, options: Omit<RestApiKeyOptions, "source">) {
        await dataAccess.client.restApiKey.deleteMany({
            where: { userId, organizationId, name: options.name, source: "CLI" },
        });
        const taken = await dataAccess.client.restApiKey.findFirst({
            where: { userId, organizationId, name: options.name },
            select: { id: true },
        });
        const name = taken ? `${options.name} (${dateFormat("UTC").formatDateTime(new Date())})` : options.name;
        return this.create(userId, organizationId, { ...options, name, source: "CLI" });
    }

    private async validScope(organizationId: string, projectIds: string[], environmentIds: string[]) {
        const [projects, environments] = await Promise.all([
            dataAccess.client.project.count({ where: { organizationId, id: { in: projectIds } } }),
            dataAccess.client.environment.findMany({
                where: { organizationId, id: { in: environmentIds } },
                select: { projectId: true },
            }),
        ]);
        if (projects !== new Set(projectIds).size || environments.length !== new Set(environmentIds).size)
            throw new ServiceException("Choose Projects and Environments of this Organization.");
        return {
            projectIds: [...new Set([...projectIds, ...environments.map((environment) => environment.projectId)])],
            environmentIds: [...new Set(environmentIds)],
        };
    }

    async deleteByIdForUser(userId: string, organizationId: string, apiKeyId: string, confirmationName: string) {
        const deleted = await dataAccess.client.restApiKey.deleteMany({
            where: { id: apiKeyId, userId, organizationId, name: confirmationName },
        });
        if (deleted.count === 0) throw new ServiceException("No API key with that name. Enter its name exactly.");
    }

    async resolveUserByRawApiKey(rawApiKey: string, userAgent?: string | null) {
        const keyHash = hashApiKey(rawApiKey);
        const now = new Date();

        const key = await dataAccess.client.restApiKey.findFirst({
            where: {
                keyHash,
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            include: {
                user: { include: { members: { include: { organization: true } } } },
            },
        });
        // A request without a User-Agent, such as one for the API's own document, keeps the last one.
        if (key) await this.recordUse(key, now, userAgent?.slice(0, USER_AGENT_MAX_LENGTH) || key.lastUserAgent);
        return key;
    }

    /** To the hour, but at once when another client or agent uses the key. */
    private async recordUse(
        key: Pick<RestApiKey, "id" | "source" | "expiresAt" | "lastUsedAt" | "lastUserAgent">,
        now: Date,
        userAgent: string | null,
    ) {
        const renew =
            key.source === "CLI" && !!key.expiresAt && key.expiresAt.getTime() - now.getTime() < CLI_KEY_RENEW_BELOW_MS;
        const stale = !key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() >= LAST_USE_PRECISION_MS;
        if (!renew && !stale && userAgent === key.lastUserAgent) return;
        await dataAccess.client.restApiKey.update({
            where: { id: key.id },
            data: {
                lastUsedAt: now,
                lastUserAgent: userAgent,
                ...(renew ? { expiresAt: new Date(now.getTime() + CLI_KEY_LIFETIME_MS) } : {}),
            },
        });
    }
}

/** Never its hash. */
const restApiKeyMetadataSelect = {
    id: true,
    name: true,
    createdAt: true,
    expiresAt: true,
    role: true,
    projectIds: true,
    environmentIds: true,
    source: true,
    lastUsedAt: true,
    lastUserAgent: true,
} satisfies Prisma.RestApiKeySelect;

const restApiKeyService = new RestApiKeyService();
export default restApiKeyService;
