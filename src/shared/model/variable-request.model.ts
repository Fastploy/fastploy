import * as z from "zod";

/** A shell identifier, as App variables allow. */
export const variableNameZodModel = z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use letters, digits and underscores.");

/** Asks a person to set variable values: an App's (or its Preview variables), or an Environment's shared ones. */
export const variableRequestCreateZodModel = z
    .object({
        appId: z.string().optional(),
        environmentId: z.string().optional(),
        preview: z.boolean().default(false),
        names: z.array(variableNameZodModel).min(1).max(50),
        note: z.string().trim().max(500).optional(),
    })
    .refine((request) => !!request.appId !== !!request.environmentId, "Name either an App or an Environment.")
    .refine((request) => !request.preview || !!request.appId, "Only an App has Preview variables.");

export type VariableRequestCreateModel = z.input<typeof variableRequestCreateZodModel>;

export const variableRequestStatusZodModel = z.object({
    id: z.string(),
    /** The page a person opens to enter the values. */
    url: z.string(),
    names: z.array(z.string()),
    /** Requested names that have a value now, whoever set it. */
    set: z.array(z.string()),
    expiresAt: z.date(),
    completedAt: z.date().nullable(),
    expired: z.boolean(),
});

export type VariableRequestStatusModel = z.infer<typeof variableRequestStatusZodModel>;

export const variableRequestValuesZodModel = z.object({
    values: z.record(variableNameZodModel, z.string().max(65_536)),
});
