import * as z from "zod";

const environmentTypeModel = z.enum(["PRODUCTION", "STAGING", "DEVELOPMENT", "CUSTOM"]);
export type EnvironmentType = z.infer<typeof environmentTypeModel>;

export const createEnvironmentModel = z.object({
    name: z.string().trim().min(1).max(50),
    type: environmentTypeModel,
    computeId: z.string().uuid(),
    copyFromEnvironmentId: z.string().optional(),
});

export type CreateEnvironmentModel = z.infer<typeof createEnvironmentModel>;
