import type { AppExecutionModel, AppExtendedSaveModel } from "@/shared/model/app-extended.model";

/** None of the database templates needs a step of its own. */
export const postCreateTemplateFunctions: Map<
    string,
    (createdApps: AppExecutionModel[]) => Promise<AppExtendedSaveModel[]>
> = new Map();
