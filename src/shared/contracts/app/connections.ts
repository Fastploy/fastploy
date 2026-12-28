import * as z from "zod";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { r2BucketCreateZodModel, r2StorageConnectionZodModel } from "@/shared/model/cloudflare.model";
import { containerRegistryConnectionEditZodModel } from "@/shared/model/container-registry-connection-edit.model";
import { gitConnectionEditZodModel } from "@/shared/model/git-connection-edit.model";
import { objectStorageConnectionEditZodModel } from "@/shared/model/object-storage-connection-edit.model";
import { integrationContracts } from "./integrations";

const admin = { kind: "organization", role: "admin" } as const;
/** The Integrations page lists every credential. */
const stale = () => [keys.prefix(integrationContracts.getIntegrations)];
const saved = z.object({ message: z.string().optional() });

const deletedActivity = (type: string, label: string): ActivitySpec => ({
    action: `${type}.delete`,
    target: (input) => ({ type, id: input.params?.connectionId ?? "" }),
    summary: () => `Deleted a ${label}`,
});

const registryConnectionChoice = z.object({
    id: z.string(),
    name: z.string(),
    provider: z.string(),
    registryHost: z.string(),
    createdAt: z.date(),
});

const listRegistryConnectionChoices = defineContract({
    surface: "app",
    method: "GET",
    path: "/registry-connections/choices",
    summary: "The Organization's Registry connections, for choosing the one that pulls an image",
    response: z.array(registryConnectionChoice),
    access: { kind: "signedIn" },
});

/** None picks the one that would pull it. */
const imageQuery = z.object({
    image: z.string().trim().min(1).max(512),
    connectionId: z.string().uuid().optional(),
});

export const connectionContracts = {
    saveGitConnection: defineContract({
        surface: "app",
        method: "POST",
        path: "/git-connections",
        summary: "Add a Git Connection, or change one; an empty token keeps the saved one",
        body: gitConnectionEditZodModel,
        response: z.undefined(),
        access: admin,
        invalidates: stale,
    }),
    deleteGitConnection: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/git-connections/:connectionId",
        summary: "Delete a Git Connection no App uses",
        params: z.object({ connectionId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "gitConnection", param: "connectionId", level: "delete" },
        destructive: true,
        activity: deletedActivity("gitConnection", "Git Connection"),
        invalidates: stale,
    }),
    getGitHubInstallUrl: defineContract({
        surface: "app",
        method: "POST",
        path: "/git-connections/github-install-url",
        summary: "Where to connect a GitHub account to this Organization",
        response: z.object({ url: z.string() }),
        access: admin,
    }),
    saveRegistryConnection: defineContract({
        surface: "app",
        method: "POST",
        path: "/registry-connections",
        summary:
            "Add a Container Registry, or change one, after a test sign-in; answers it as the image picker lists it",
        body: containerRegistryConnectionEditZodModel,
        response: saved.extend({ connection: registryConnectionChoice }),
        access: admin,
        invalidates: () => [...stale(), keys.prefix(listRegistryConnectionChoices)],
    }),
    deleteRegistryConnection: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/registry-connections/:connectionId",
        summary: "Delete a Container Registry no App pulls with",
        params: z.object({ connectionId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "registryConnection", param: "connectionId", level: "delete" },
        destructive: true,
        activity: deletedActivity("registryConnection", "Container Registry"),
        invalidates: () => [...stale(), keys.prefix(listRegistryConnectionChoices)],
    }),
    listRegistryConnectionChoices,
    listRegistryRepositories: defineContract({
        surface: "app",
        method: "GET",
        path: "/registry-repositories",
        summary: "The images a Registry connection can pull, for picking one",
        query: z.object({ connectionId: z.string().uuid() }),
        response: z.array(z.string()),
        access: { kind: "signedIn" },
    }),
    listImageTags: defineContract({
        surface: "app",
        method: "GET",
        path: "/image-tags",
        summary: "An image's tags, newest first, read with the chosen connection or the one that would pull it",
        query: imageQuery,
        response: z.array(z.string()),
        access: { kind: "signedIn" },
    }),
    inspectImage: defineContract({
        surface: "app",
        method: "GET",
        path: "/image-inspection",
        summary: "Which connection pulls an image, the ports it exposes, or why a Server could not pull it",
        query: imageQuery,
        response: z.object({
            connection: z.object({ id: z.string(), name: z.string() }).nullable(),
            ports: z.array(z.number()),
            problem: z.enum(["unauthorized", "forbidden", "not_found", "unreachable"]).nullable(),
            message: z.string().nullable(),
        }),
        access: { kind: "signedIn" },
    }),
    saveStorageConnection: defineContract({
        surface: "app",
        method: "POST",
        path: "/storage-connections",
        summary:
            "Add a Storage Connection, or change one, after a test that lists, writes and deletes; empty keys keep the saved ones",
        body: objectStorageConnectionEditZodModel,
        response: saved,
        access: admin,
        invalidates: stale,
    }),
    deleteStorageConnection: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/storage-connections/:connectionId",
        summary:
            "Delete a Storage Connection no Backup schedule and no Compute image uses, and the R2 API token Fastploy created for it; `warning` names the token or old Backups left to delete by hand",
        params: z.object({ connectionId: z.string() }),
        response: z.object({ warning: z.string().nullable() }),
        access: { kind: "resource", resource: "storageConnection", param: "connectionId", level: "delete" },
        destructive: true,
        activity: deletedActivity("storageConnection", "Storage Connection"),
        invalidates: stale,
    }),
    createR2Bucket: defineContract({
        surface: "app",
        method: "POST",
        path: "/storage-connections/r2-bucket",
        summary:
            "Create an R2 bucket for Backups through the Organization's Cloudflare connection; `keys` says whether Fastploy can create its key or the person pastes one",
        body: r2BucketCreateZodModel,
        response: z.object({ keys: z.enum(["create", "paste"]) }),
        access: admin,
    }),
    saveR2StorageConnection: defineContract({
        surface: "app",
        method: "POST",
        path: "/storage-connections/r2",
        summary:
            "Add the Storage Connection of an R2 bucket from the token pasted for it, or without one from a token Fastploy creates for the bucket",
        body: r2StorageConnectionZodModel,
        response: z.undefined(),
        access: admin,
        invalidates: stale,
    }),
};
