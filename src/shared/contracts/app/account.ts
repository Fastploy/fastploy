import * as z from "zod";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { emailChangeZodModel, profileNameZodModel } from "@/shared/model/account.model";
import { restApiKeyCreateZodModel } from "@/shared/model/rest-api-key.model";
import { profilePasswordChangeZodModel } from "@/shared/model/update-password.model";
import { meContracts } from "./me";

const apiKeyZodModel = z.object({
    id: z.string(),
    name: z.string(),
    createdAt: z.date(),
    expiresAt: z.date().nullable(),
    role: z.string(),
    projectIds: z.array(z.string()),
    environmentIds: z.array(z.string()),
    source: z.string(),
    lastUsedAt: z.date().nullable(),
    lastUserAgent: z.string().nullable(),
});

const getAccount = defineContract({
    surface: "app",
    method: "GET",
    path: "/account",
    summary: "What Account and security shows besides /me: whether email changes are available",
    response: z.object({ emailAvailable: z.boolean() }),
    access: { kind: "signedIn" },
});

const listApiKeys = defineContract({
    surface: "app",
    method: "GET",
    path: "/account/api-keys",
    summary: "The signed-in person's API keys in the active Organization, and the Projects a new key can be limited to",
    response: z.object({
        apiKeys: z.array(apiKeyZodModel),
        projects: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
    access: { kind: "signedIn" },
});

function apiKeyActivity(action: string, summary: (name: string) => string, from: "body" | "query"): ActivitySpec {
    const nameOf = (input: { body?: unknown; query?: Record<string, unknown> }) =>
        String(from === "body" ? (input.body as { name?: unknown })?.name : input.query?.confirmationName);
    return {
        action,
        target: (input) => ({ type: "restApiKey", id: input.params?.keyId ?? nameOf(input) }),
        summary: (input) => summary(nameOf(input)),
    };
}

export const accountContracts = {
    getAccount,
    listApiKeys,
    saveProfileName: defineContract({
        surface: "app",
        method: "POST",
        path: "/account/profile",
        summary: "Rename the signed-in person",
        body: profileNameZodModel,
        response: z.undefined(),
        access: { kind: "signedIn", withoutOrganization: true },
        invalidates: () => [keys.prefix(meContracts.getMe)],
    }),
    changePassword: defineContract({
        surface: "app",
        method: "POST",
        path: "/account/password",
        summary: "Change the signed-in person's password, which signs out their other devices",
        body: profilePasswordChangeZodModel,
        response: z.undefined(),
        rateLimit: { key: "identity", max: 5, windowSeconds: 60 },
        access: { kind: "signedIn", withoutOrganization: true },
    }),
    requestEmailChange: defineContract({
        surface: "app",
        method: "POST",
        path: "/account/email-change",
        summary: "Send the approval of a new email address to the current inbox",
        body: emailChangeZodModel,
        response: z.object({ message: z.string() }),
        rateLimit: { key: "identity", max: 3, windowSeconds: 60 },
        access: { kind: "signedIn", withoutOrganization: true },
    }),
    createApiKey: defineContract({
        surface: "app",
        method: "POST",
        path: "/account/api-keys",
        summary: "Create a REST API key, whose only readable copy this answers",
        body: restApiKeyCreateZodModel,
        response: z.object({ rawApiKey: z.string() }),
        access: { kind: "signedIn" },
        invalidates: () => [keys.prefix(listApiKeys)],
        activity: apiKeyActivity("restApiKey.create", (name) => `Created the API key ${name}`, "body"),
    }),
    deleteApiKey: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/account/api-keys/:keyId",
        summary: "Delete one of the signed-in person's API keys, with its name typed as confirmation",
        params: z.object({ keyId: z.string() }),
        query: z.object({ confirmationName: z.string().max(200) }),
        response: z.undefined(),
        access: { kind: "resource", resource: "restApiKey", param: "keyId", level: "delete" },
        destructive: true,
        invalidates: () => [keys.prefix(listApiKeys)],
        activity: apiKeyActivity("restApiKey.delete", (name) => `Deleted the API key ${name}`, "query"),
    }),
};
