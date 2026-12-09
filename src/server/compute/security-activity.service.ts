import type { Prisma } from "@prisma/client";
import type { SecurityActivityView } from "@/shared/model/security-activity.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";

export type SecurityActor =
    | { type: "USER"; userId: string; email: string }
    | { type: "API_KEY"; userId: string; email: string }
    | { type: "SYSTEM" };

type SecurityActivityInput = {
    computeId: string;
    /** Its name is stored, so the entry outlives the Server. */
    server?: { id: string; name: string };
    appId?: string;
    actor: SecurityActor;
    /** Same as the platform audit log's where both record it, such as "security.firewall.add". */
    action: string;
    summary: string;
    /** Keys that name secrets are dropped, but pass no secret at all. */
    details?: Record<string, unknown>;
    at?: Date;
    dedupeKey?: string;
};

export const SECURITY_ACTIVITY_RETENTION_MS = 365 * 24 * 60 * 60_000;
const MAX_PAGE = 200;
const SECRET_KEY = /secret|token|password|credential|^code$|cipher|hash/i;

class SecurityActivityService {
    /** Call it after the change succeeded. Returns false when `dedupeKey` was recorded before. */
    async record(input: SecurityActivityInput): Promise<boolean> {
        const { count } = await dataAccess.client.securityActivity.createMany({
            data: [
                {
                    computeId: input.computeId,
                    nodeId: input.server?.id ?? null,
                    serverName: input.server?.name ?? null,
                    appId: input.appId ?? null,
                    ...actorColumns(input.actor),
                    action: input.action,
                    summary: input.summary.slice(0, 500),
                    details: withoutSecrets(input.details ?? {}) as Prisma.InputJsonValue,
                    dedupeKey: input.dedupeKey ?? null,
                    createdAt: input.at ?? new Date(),
                },
            ],
            skipDuplicates: true,
        });
        return count === 1;
    }

    /** Ordered by time and then ID, so entries of the same instant keep their order. */
    async list(computeId: string, { before, limit = MAX_PAGE }: { before?: string; limit?: number } = {}) {
        const cursor = before
            ? await dataAccess.client.securityActivity.findFirst({
                  where: { id: before, computeId },
                  select: { id: true, createdAt: true },
              })
            : null;
        if (before && !cursor) throw new ServiceException("That entry is not in the Security activity any more.");
        const after = cursor
            ? {
                  OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }],
              }
            : {};
        const rows = await dataAccess.client.securityActivity.findMany({
            where: { computeId, ...after },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: Math.min(Math.max(1, limit), MAX_PAGE),
            select: {
                id: true,
                createdAt: true,
                action: true,
                summary: true,
                serverName: true,
                actorType: true,
                actorName: true,
                details: true,
            },
        });
        return rows.map(
            ({ actorType, actorName, details, ...row }): SecurityActivityView => ({
                ...row,
                actor: { type: actorType as SecurityActivityView["actor"]["type"], name: actorName },
                details: (details ?? {}) as Record<string, unknown>,
            }),
        );
    }

    async prune(now = new Date()) {
        const { count } = await dataAccess.client.securityActivity.deleteMany({
            where: { createdAt: { lt: new Date(now.getTime() - SECURITY_ACTIVITY_RETENTION_MS) } },
        });
        return count;
    }
}

function actorColumns(actor: SecurityActor) {
    if (actor.type === "SYSTEM") return { actorType: "SYSTEM", actorId: null, actorName: "Fastploy" };
    return {
        actorType: actor.type,
        actorId: actor.userId,
        actorName: actor.type === "API_KEY" ? `${actor.email} (REST API key)` : actor.email,
    };
}

function withoutSecrets(details: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(details)
            .filter(([key, value]) => !SECRET_KEY.test(key) && value !== undefined)
            .map(([key, value]) => [key, isRecord(value) ? withoutSecrets(value) : value]),
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

const securityActivityService = new SecurityActivityService();
export default securityActivityService;
