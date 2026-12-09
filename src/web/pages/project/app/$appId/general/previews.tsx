import { zodResolver } from "@hookform/resolvers/zod";
import type { ReactNode } from "react";
import { useWatch } from "react-hook-form";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { type AppPreviewsModel, appPreviewsZodModel, MAX_PREVIEWS } from "@/shared/model/app-git-automation.model";
import type { AppVariablesViewModel } from "@/shared/model/env-edit.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import { useAppSettingSave } from "../use-app-setting-save";
import { VariablesCard } from "../variables/env-edit";
import { FieldLabel, SwitchField } from "./setting-fields";

type PreviewsContext = {
    /** The Project's Environments previews may run in: not the App's own, and not production. */
    environments: { id: string; name: string }[];
    /** Preview variables: names for readers, the editable text for people who can change the App. */
    variables: AppVariablesViewModel;
};

/**
 * Pull request previews and the Environment they run in. A preview never gets this App's variables; its
 * Preview Environment supplies the Compute, shared variables and Zeeli Vault, and `PreviewVariables` the rest.
 */
export default function Previews({
    app,
    readonly,
    environments,
}: {
    app: AppExtendedModel;
    readonly: boolean;
    environments: PreviewsContext["environments"];
}) {
    const form = useSavedValuesForm<z.input<typeof appPreviewsZodModel>, unknown, AppPreviewsModel>(
        {
            previewsEnabled: Boolean(app.previewEnvironmentId),
            previewEnvironmentId: app.previewEnvironmentId ?? "",
        },
        { resolver: zodResolver(appPreviewsZodModel), disabled: readonly },
    );
    const savePreviews = useAppSettingSave(appContracts.saveAppPreviews, app.id);
    const enabled = useWatch({ control: form.control, name: "previewsEnabled" });
    const noEnvironment = environments.length === 0;

    return (
        <SettingsFormCard
            title="Pull request previews"
            form={form}
            save={(_state, values) => savePreviews(values)}
            saved="Previews saved"
            editable={!readonly}
        >
            <SwitchField
                control={form.control}
                name="previewsEnabled"
                label="Pull request previews"
                hint={`One App per PR, deleted on close. Max ${MAX_PREVIEWS}. Never gets this App's variables.`}
                description={noEnvironment ? "Add another Environment to this Project first." : undefined}
                disabled={noEnvironment && !enabled}
            />
            {enabled && (
                <FormField
                    control={form.control}
                    name="previewEnvironmentId"
                    render={({ field }) => (
                        <FormItem>
                            <FieldLabel hint="Changing it deletes open previews.">Run in</FieldLabel>
                            <ChoiceSelect
                                value={field.value}
                                onValueChange={field.onChange}
                                disabled={field.disabled}
                                placeholder="Choose an Environment"
                                formControl
                                options={environments.map(({ id, name }) => ({ value: id, label: name }))}
                            />
                            <FormMessage />
                        </FormItem>
                    )}
                />
            )}
        </SettingsFormCard>
    );
}

/** The Preview variables of an App, which its previews, or its service in Environment Previews, deploy with. */
export function PreviewVariables({
    app,
    readonly,
    variables,
    description,
}: {
    app: AppExtendedModel;
    readonly: boolean;
    variables: AppVariablesViewModel;
    /** One short sentence, for an App whose previews are not obvious from the page, like a Stack's service. */
    description?: ReactNode;
}) {
    const savePreviewVariables = useAppSettingSave(appContracts.saveAppPreviewVariables, app.id);
    return (
        <VariablesCard
            title="Preview variables"
            description={description}
            variables={variables}
            editable={!readonly}
            save={(_state, values) => savePreviewVariables(values)}
            saved="Preview variables saved"
            savedDescription="Previews use them from their next Deployment."
            emptyMessage="No Preview variables"
        />
    );
}
