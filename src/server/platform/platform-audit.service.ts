import type { Prisma } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";

const SENSITIVE_KEY = /authorization|cookie|password|secret|token|private.?key|credential/i;

function sanitize(value: unknown, depth = 0): Prisma.InputJsonValue | undefined {
    if (depth > 5 || value === undefined) return undefined;
    if (value === null) return "[NULL]";
    switch (typeof value) {
        case "string":
            return value.length > 1_000 ? `${value.slice(0, 1_000)}…` : value;
        case "number":
        case "boolean":
            return value;
        case "object": {
            if (Array.isArray(value)) {
                return value.slice(0, 100).map((item) => sanitize(item, depth + 1) ?? "[UNSUPPORTED]");
            }
            const sanitized: Record<string, Prisma.InputJsonValue> = {};
            for (const [key, item] of Object.entries(value).slice(0, 100)) {
                sanitized[key] = SENSITIVE_KEY.test(key)
                    ? "[REDACTED]"
                    : (sanitize(item, depth + 1) ?? "[UNSUPPORTED]");
            }
            return sanitized;
        }
        case "bigint":
        case "symbol":
            return String(value);
        case "function":
        case "undefined":
            break;
    }
    // A function's text is its source code, not data to audit; undefined returned above.
    return undefined;
}

interface PlatformAuditInput {
    actor?: { userId: string; email: string; role: string };
    action: string;
    targetType: string;
    targetId?: string;
    organizationId?: string;
    outcome?: "SUCCESS" | "DENIED" | "FAILURE";
    reason?: string;
    requestId?: string;
    ipAddress?: string;
    userAgent?: string;
    metadata?: unknown;
}

class PlatformAuditService {
    async record(
        input: PlatformAuditInput,
        database: Pick<Prisma.TransactionClient, "platformAuditEvent"> = dataAccess.client,
    ) {
        return database.platformAuditEvent.create({
            data: {
                actorUserId: input.actor?.userId,
                actorEmail: input.actor?.email,
                actorRole: input.actor?.role,
                action: input.action,
                targetType: input.targetType,
                targetId: input.targetId,
                organizationId: input.organizationId,
                outcome: input.outcome ?? "SUCCESS",
                reason: input.reason?.slice(0, 500),
                requestId: input.requestId,
                ipAddress: input.ipAddress?.slice(0, 128),
                userAgent: input.userAgent?.slice(0, 500),
                metadata: sanitize(input.metadata),
            },
        });
    }
}

const platformAuditService = new PlatformAuditService();
export default platformAuditService;
