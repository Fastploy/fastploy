import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { globalBuildJobSchemaZod } from "@/shared/model/global-build-job.model";

export const buildsContracts = {
    listBuilds: defineContract({
        surface: "app",
        method: "GET",
        path: "/builds",
        summary:
            "The Builds of the Apps the person may read on every Compute, newest first; available is false when none could be listed",
        response: z.object({ builds: z.array(globalBuildJobSchemaZod), available: z.boolean() }),
        access: { kind: "signedIn" },
    }),
    stopBuild: defineContract({
        surface: "app",
        method: "POST",
        path: "/builds/:buildId/stop",
        summary: "Stop a Build: the Deployment it builds for is cancelled, so its record says who stopped it",
        params: z.object({ buildId: z.string().min(1) }),
        response: z.undefined(),
        access: { kind: "resource", resource: "build", param: "buildId", level: "write" },
        destructive: true,
        activity: {
            action: "build.stop",
            target: (input) => ({ type: "build", id: input.params?.buildId ?? "" }),
            summary: (input) => `Stopped the Build ${input.params?.buildId ?? ""}`,
        },
        invalidates: () => [
            ["app", "builds"],
            ["app", "deployments"],
        ],
    }),
};
