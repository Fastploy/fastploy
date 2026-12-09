import * as z from "zod";
import { variableNameZodModel } from "./variable-request.model";

/** Variables as editable dotenv text, and the revision they were loaded at. */
export const appVariablesFormZodModel = z.object({
    variables: z.string(),
    revision: z.string(),
});

export type AppVariablesFormModel = z.infer<typeof appVariablesFormZodModel>;

/** What the App page gets: the editable form for users who can change the App, only names otherwise. */
export type AppVariablesViewModel = { names: string[]; form?: AppVariablesFormModel };

/** The names marked Used at build, from any source; the automatic rule adds its own. */
export const buildVariableNamesFormZodModel = z.object({
    buildVariableNames: z.array(variableNameZodModel).max(500),
});

export type BuildVariableNamesFormModel = z.infer<typeof buildVariableNamesFormZodModel>;
