import { useState } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import type { AppVariablesFormModel } from "@/shared/model/env-edit.model";
import { isConfiguredSource } from "@/shared/utils/git-source.utils";
import { parseEnvironmentVariableNames } from "@/web/components/custom/environment-variable-editor.utils";
import { useSourceSave } from "./use-source-save";

/**
 * Saving the wizard's source. First setup asks for variables too, so the first build has them.
 * Changing the source later leaves variables to their own tab.
 */
export function useWizardSave(
    app: AppExtendedModel,
    source: AppSourceInfoInputModel,
    initialVariables?: AppVariablesFormModel,
) {
    const includeVariables = app.appType === "APP" && !isConfiguredSource(app) && initialVariables !== undefined;
    const [envVars, setEnvVars] = useState(initialVariables?.variables ?? "");
    const { pendingSaveAction, save } = useSourceSave({
        appId: app.id,
        source,
        variables:
            includeVariables && envVars !== initialVariables.variables
                ? { variables: envVars, revision: initialVariables.revision }
                : undefined,
    });
    return {
        includeVariables,
        envVars,
        setEnvVars,
        variableCount: includeVariables ? parseEnvironmentVariableNames(envVars).length : undefined,
        pendingSaveAction,
        save,
    };
}
