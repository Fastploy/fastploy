import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { ProjectModel } from "@/shared/model/prisma.model";

const projectWriteSchema = ProjectModel.omit({ createdAt: true, updatedAt: true, organizationId: true }).extend({
    id: z.string().optional(),
    computeId: z.string().uuid().optional(),
});

export const projectContracts = {
    listProjects: defineContract({
        surface: "v1",
        method: "GET",
        path: "/projects",
        summary: "List projects, leaving out those being deleted",
        response: z.array(ProjectModel),
        access: { kind: "signedIn" },
    }),
    getProject: defineContract({
        surface: "v1",
        method: "GET",
        path: "/projects/:id",
        summary: "Get project",
        params: z.object({ id: z.string() }),
        response: ProjectModel,
        access: { kind: "resource", resource: "project", param: "id", level: "read" },
    }),
    saveProject: defineContract({
        surface: "v1",
        method: "POST",
        path: "/projects",
        summary: "Create or update project",
        body: projectWriteSchema,
        response: ProjectModel,
        access: { kind: "organization", role: "admin" },
    }),
    deleteProject: defineContract({
        surface: "v1",
        method: "DELETE",
        path: "/projects/:id",
        summary:
            "Delete project: its apps are deleted in the background, then the project; withoutLastBackup=true skips their last Backups",
        params: z.object({ id: z.string() }),
        query: z.object({
            confirmationName: z.string().min(1),
            withoutLastBackup: z
                .enum(["true", "false"])
                .default("false")
                .transform((value) => value === "true"),
        }),
        response: z.undefined(),
        access: { kind: "resource", resource: "project", param: "id", level: "delete" },
    }),
};
