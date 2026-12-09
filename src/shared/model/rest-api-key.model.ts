import type { RestApiKey } from "@prisma/client";
import * as z from "zod";
import { stringToOptionalDate } from "@/shared/utils/zod.utils";

const restApiKeyRoles = ["FULL", "DEPLOY", "READ"] as const;

/** One name per role, in the create dialog, the CLI approval and the key list alike. */
export const restApiKeyRoleLabels: Record<(typeof restApiKeyRoles)[number], string> = {
    FULL: "Full access",
    DEPLOY: "Deploy only",
    READ: "Read only",
};

/** The roles as people choose them, most powerful first. */
export const restApiKeyRoleChoices = restApiKeyRoles.map((role): [(typeof restApiKeyRoles)[number], string] => [
    role,
    restApiKeyRoleLabels[role],
]);

export const restApiKeyCreateZodModel = z.object({
    name: z.string().min(1),
    expiresAt: stringToOptionalDate,
    role: z.enum(restApiKeyRoles).default("FULL"),
    /** Empty reaches every Project the user can. */
    projectIds: z.array(z.string()).max(100).default([]),
});

export type RestApiKeyCreateModel = z.input<typeof restApiKeyCreateZodModel>;
export type RestApiKeyMetadata = Pick<
    RestApiKey,
    | "id"
    | "name"
    | "createdAt"
    | "expiresAt"
    | "role"
    | "projectIds"
    | "environmentIds"
    | "source"
    | "lastUsedAt"
    | "lastUserAgent"
>;
