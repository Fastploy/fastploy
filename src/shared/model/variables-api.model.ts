import * as z from "zod";
import { variableNameZodModel } from "./variable-request.model";

/** Variables to set by name; `null` removes one. Names and values are checked like the dashboard's editor. */
/**
 * The body a variables change may send: up to 100 values of 64 KiB, about 6.5 MB as JSON, with room for escaped
 * characters. The contracts that take `variableChangeZodModel` declare it as `maxBodyBytes`.
 */
export const VARIABLE_CHANGE_MAX_BODY_BYTES = 8 * 1024 * 1024;

export const variableChangeZodModel = z.object({
    variables: z
        .record(z.string().min(1).max(256), z.string().max(65_536).nullable())
        .refine((variables) => Object.keys(variables).length > 0, "Name at least one variable.")
        .refine((variables) => Object.keys(variables).length <= 100, "Change at most 100 variables at once."),
});

export const variableNamesResponseZodModel = z.object({ names: z.array(z.string()) });

/** Names to mark Used at build (true) or to unmark (false); the App's other marked names stay. */
export const buildVariableChangeZodModel = z.object({
    build: z
        .record(variableNameZodModel, z.boolean())
        .refine((build) => Object.keys(build).length > 0, "Name at least one variable.")
        .refine((build) => Object.keys(build).length <= 100, "Change at most 100 variables at once."),
});

/** The names an App marks Used at build; the automatic rule adds names like NEXT_PUBLIC_* on its own. */
export const buildVariableNamesResponseZodModel = z.object({ buildVariableNames: z.array(z.string()) });
