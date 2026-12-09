import { zodResolver } from "@hookform/resolvers/zod";
import type { useForm } from "react-hook-form";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { type AppBuildConfigModel, appBuildConfigZodModel } from "@/shared/model/app-build-config.model";
import {
    appBuildMethodZodModel,
    buildMethodDescriptions,
    buildMethodLabels,
    toBuildMethod,
} from "@/shared/model/app-source-info.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { LearnMore } from "@/web/components/custom/learn-more";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormDescription, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import type { AppSettingsProps } from "../app-settings.types";
import { deployNowAction } from "../deploy-now";
import { useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";
import { useAppSettingSave } from "../use-app-setting-save";
import { BuildArgsField } from "./build-args-field";
import { FieldLabel } from "./setting-fields";

type BuildForm = ReturnType<typeof useForm<z.input<typeof appBuildConfigZodModel>, unknown, AppBuildConfigModel>>;
type TextField = "rootDirectory" | "dockerfilePath" | "dockerBuildContext" | "dockerBuildTarget";

export default function GeneralAppBuildConfig({ app, readonly }: AppSettingsProps) {
    const guarded = useFileGuardedSave(app.id);
    const saveAppBuildConfig = useAppSettingSave(appContracts.saveAppBuildConfig, app.id);
    const form = useSavedValuesForm<z.input<typeof appBuildConfigZodModel>, unknown, AppBuildConfigModel>(
        {
            buildMethod: toBuildMethod(app.buildMethod),
            dockerfilePath: app.dockerfilePath || "./Dockerfile",
            rootDirectory: app.rootDirectory ?? "",
            dockerBuildContext: app.dockerBuildContext ?? "",
            dockerBuildTarget: app.dockerBuildTarget ?? "",
            dockerBuildArgs: "",
        },
        { resolver: zodResolver(appBuildConfigZodModel), disabled: readonly },
    );
    const buildMethod = form.watch("buildMethod");
    const dockerfile = buildMethod === "DOCKERFILE";
    return (
        <SettingsFormCard
            title="Build"
            form={form}
            save={(_state, values) =>
                guarded(changedFields(form.formState.dirtyFields), () => saveAppBuildConfig(values))
            }
            saved="Build settings saved"
            savedDescription="Deploy the App to apply them."
            savedAction={deployNowAction(app.id)}
            afterSave={(values) => ({ ...values, dockerBuildArgs: "" })}
            editable={!readonly}
        >
            <FormField
                control={form.control}
                name="buildMethod"
                render={({ field }) => (
                    <FormItem>
                        <FieldLabel file={["buildMethod"]}>Build method</FieldLabel>
                        <ChoiceSelect
                            value={field.value}
                            onValueChange={field.onChange}
                            disabled={field.disabled}
                            formControl
                            options={appBuildMethodZodModel.options.map((value) => ({
                                value,
                                label: buildMethodLabels[value],
                            }))}
                        />
                        <FormDescription>{buildMethodDescriptions[buildMethod]}</FormDescription>
                    </FormItem>
                )}
            />
            {dockerfile ? (
                <>
                    <BuildTextField
                        form={form}
                        name="dockerfilePath"
                        label="Dockerfile path"
                        placeholder="Dockerfile"
                    />
                    <BuildTextField
                        form={form}
                        name="dockerBuildContext"
                        label="Build context"
                        placeholder="The Dockerfile's folder"
                    />
                    <BuildTextField
                        form={form}
                        name="dockerBuildTarget"
                        label="Target stage"
                        placeholder="Last stage"
                    />
                    <FormField
                        control={form.control}
                        name="dockerBuildArgs"
                        render={({ field }) => (
                            <FormItem>
                                <FieldLabel
                                    file={["dockerBuildArgs"]}
                                    hint="Saved arguments stay hidden. Rows you add replace all of them."
                                >
                                    Build arguments
                                </FieldLabel>
                                <FormControl>
                                    <BuildArgsField
                                        value={field.value ?? ""}
                                        onChange={field.onChange}
                                        disabled={field.disabled}
                                    />
                                </FormControl>
                                <FormDescription>
                                    Not for secrets; mark a variable Used at build instead.{" "}
                                    <LearnMore href="/docs/builds" />
                                </FormDescription>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                </>
            ) : (
                <BuildTextField form={form} name="rootDirectory" label="Root directory" placeholder="." />
            )}
        </SettingsFormCard>
    );
}

function BuildTextField({
    form,
    name,
    label,
    placeholder,
}: {
    form: BuildForm;
    name: TextField;
    label: string;
    placeholder: string;
}) {
    return (
        <FormField
            control={form.control}
            name={name}
            render={({ field }) => (
                <FormItem>
                    <FieldLabel file={[name]}>{label}</FieldLabel>
                    <FormControl>
                        <Input {...field} value={field.value ?? ""} placeholder={placeholder} className="font-mono" />
                    </FormControl>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}
