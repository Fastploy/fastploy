import { zodResolver } from "@hookform/resolvers/zod";
import { IconGitBranch as BranchIcon } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { type AppBranchModel, appBranchZodModel } from "@/shared/model/app-build-config.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { SearchableSelect } from "@/web/components/custom/searchable-select";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormDescription, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import type { AppSettingsProps } from "../app-settings.types";
import { deployNowAction } from "../deploy-now";
import { useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";
import { useAppSettingSave } from "../use-app-setting-save";
import { branchNames } from "./app-branch.utils";
import { FieldLabel } from "./setting-fields";

/**
 * The branches of the App's repository. The key holds the repository, so choosing another reads its branches; it stays
 * outside the App's keys, which every save and Deployment invalidates, as each read lists them from the Git provider.
 */
function useBranches(app: AppExtendedModel, enabled: boolean) {
    const { client } = useApiContext();
    const { githubRepositoryId, gitUrl, gitConnectionId } = app;
    return useQuery({
        queryKey: [
            "app",
            "repository-branches",
            app.id,
            app.sourceType,
            { githubRepositoryId, gitUrl, gitConnectionId },
        ],
        queryFn: ({ signal }) => client.call(appContracts.listAppBranches, { params: { appId: app.id } }, { signal }),
        enabled,
    });
}

/**
 * The branch a Git App builds from, and the folder a build without a Dockerfile path starts in: one setting, saved
 * here and offered to deploy, while Change on the Source card picks another repository.
 */
export default function GeneralAppBranch({ app, readonly }: AppSettingsProps) {
    const guarded = useFileGuardedSave(app.id);
    const saveAppBranch = useAppSettingSave(appContracts.saveAppBranch, app.id);
    const branches = useBranches(app, !readonly);
    const form = useSavedValuesForm<z.input<typeof appBranchZodModel>, unknown, AppBranchModel>(
        { gitBranch: app.gitBranch ?? "", rootDirectory: app.rootDirectory ?? "" },
        { resolver: zodResolver(appBranchZodModel), disabled: readonly },
    );
    const dockerfile = app.buildMethod === "DOCKERFILE";
    return (
        <SettingsFormCard
            title="Branch"
            form={form}
            save={(_state, values) => guarded(changedFields(form.formState.dirtyFields), () => saveAppBranch(values))}
            saved="Branch saved"
            savedDescription="Deploy the App to build it."
            savedAction={deployNowAction(app.id)}
            editable={!readonly}
        >
            <FormField
                control={form.control}
                name="gitBranch"
                render={({ field }) => (
                    <FormItem>
                        <FieldLabel file={["gitBranch"]} hidden>
                            Branch
                        </FieldLabel>
                        <FormControl>
                            <SearchableSelect
                                value={field.value}
                                items={branchNames(field.value, branches.data).map((name) => ({
                                    value: name,
                                    label: name,
                                    icon: <BranchIcon className="size-4 shrink-0" />,
                                }))}
                                placeholder="Choose a branch"
                                searchPlaceholder="Search branches…"
                                emptyMessage="No branch matches."
                                searchThreshold={0}
                                disabled={field.disabled}
                                onChange={field.onChange}
                            />
                        </FormControl>
                        {Boolean(branches.error) && (
                            <FormDescription>Couldn't list the repository's branches. Try again later.</FormDescription>
                        )}
                        <FormMessage />
                    </FormItem>
                )}
            />
            {!dockerfile && (
                <FormField
                    control={form.control}
                    name="rootDirectory"
                    render={({ field }) => (
                        <FormItem>
                            <FieldLabel file={["rootDirectory"]}>Root directory</FieldLabel>
                            <FormControl>
                                <Input
                                    {...field}
                                    value={field.value ?? ""}
                                    placeholder="The repository root, or a folder like apps/web"
                                    className="font-mono"
                                />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />
            )}
        </SettingsFormCard>
    );
}
