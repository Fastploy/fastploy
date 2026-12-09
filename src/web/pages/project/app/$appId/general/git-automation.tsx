import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { type AppGitAutomationModel, appGitAutomationZodModel } from "@/shared/model/app-git-automation.model";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormDescription, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Textarea } from "@/web/components/ui/textarea";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import type { AppSettingsProps } from "../app-settings.types";
import { useAppSettingSave } from "../use-app-setting-save";
import { Disclosure, FieldLabel, SwitchField } from "./setting-fields";

/** Whether GitHub pushes or tags deploy this App, and which files count. */
export default function GitAutomation({
    app,
    readonly,
    pushDeploySiblings,
}: AppSettingsProps & { pushDeploySiblings: number }) {
    const form = useSavedValuesForm<z.input<typeof appGitAutomationZodModel>, unknown, AppGitAutomationModel>(
        {
            autoDeploy: app.autoDeploy,
            deployTrigger: app.deployTrigger === "TAG" ? "TAG" : "PUSH",
            watchPaths: app.watchPaths.join("\n"),
        },
        { resolver: zodResolver(appGitAutomationZodModel), disabled: readonly },
    );
    const saveGitAutomation = useAppSettingSave(appContracts.saveAppGitAutomation, app.id);
    const autoDeploy = form.watch("autoDeploy");
    const trigger = form.watch("deployTrigger");

    return (
        <SettingsFormCard
            title="Automatic deploys"
            form={form}
            save={(_state, values) => saveGitAutomation(values)}
            saved="Automatic deploys saved"
            editable={!readonly}
        >
            <SwitchField
                control={form.control}
                name="autoDeploy"
                label={trigger === "TAG" ? "Deploy on new tags" : `Deploy on push to ${app.gitBranch}`}
            />
            {autoDeploy && (
                <>
                    {trigger === "PUSH" && (
                        <FormField
                            control={form.control}
                            name="watchPaths"
                            render={({ field }) => (
                                <FormItem>
                                    <FieldLabel hint="Only deploy when these files change.">Watch paths</FieldLabel>
                                    <FormControl>
                                        <Textarea
                                            {...field}
                                            rows={3}
                                            className="font-mono"
                                            placeholder={"apps/web/**\npackages/ui"}
                                            spellCheck={false}
                                        />
                                    </FormControl>
                                    {pushDeploySiblings > 0 && (
                                        <FormDescription>
                                            {pushDeploySiblings === 1
                                                ? "1 other App deploys"
                                                : `${pushDeploySiblings} other Apps deploy`}{" "}
                                            from this branch.
                                        </FormDescription>
                                    )}
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                    )}
                    {/* Tag deploys are rare, so the choice sits folded; open while an App uses it. */}
                    <Disclosure title="Advanced" defaultOpen={app.deployTrigger === "TAG"}>
                        <LabeledFormField
                            control={form.control}
                            name="deployTrigger"
                            label="Deploy when"
                            render={({ field }) => (
                                <Select value={field.value} onValueChange={field.onChange} disabled={field.disabled}>
                                    <FormControl>
                                        <SelectTrigger>
                                            <SelectValue />
                                        </SelectTrigger>
                                    </FormControl>
                                    <SelectContent>
                                        <SelectItem value="PUSH">A push to {app.gitBranch}</SelectItem>
                                        <SelectItem value="TAG">A new tag</SelectItem>
                                    </SelectContent>
                                </Select>
                            )}
                        />
                    </Disclosure>
                </>
            )}
        </SettingsFormCard>
    );
}
