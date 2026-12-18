import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { type PreDeployStepModel, preDeployStepZodModel } from "@/shared/model/app-container-config.model";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import type { AppSettingsProps } from "../app-settings.types";
import { deployNowAction } from "../deploy-now";
import { useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";
import { useAppSettingSave } from "../use-app-setting-save";
import { FieldLabel, SwitchField } from "./setting-fields";

/** A command such as database migrations that must finish before the new version goes live. */
export default function PreDeployStep({ app, readonly }: AppSettingsProps) {
    const guarded = useFileGuardedSave(app.id);
    const savePreDeployStep = useAppSettingSave(appContracts.saveAppPreDeployStep, app.id);
    const form = useSavedValuesForm<z.input<typeof preDeployStepZodModel>, unknown, PreDeployStepModel>(
        { preDeployCommand: app.preDeployCommand ?? "", preDeployBackup: app.preDeployBackup },
        { resolver: zodResolver(preDeployStepZodModel), disabled: readonly },
    );
    return (
        <SettingsFormCard
            form={form}
            save={(_state, values) =>
                guarded(changedFields(form.formState.dirtyFields), () => savePreDeployStep(values))
            }
            saved="Pre-deploy command saved"
            savedDescription="It runs on the next deploy."
            savedAction={deployNowAction(app.id)}
            editable={!readonly}
        >
            <FormField
                control={form.control}
                name="preDeployCommand"
                render={({ field }) => (
                    <FormItem>
                        <FieldLabel
                            file={["preDeployCommand"]}
                            hint="Runs before each deploy goes live, like migrations; a failure keeps the current version. Shell syntax works. Volumes aren't mounted."
                        >
                            Pre-deploy command
                        </FieldLabel>
                        <FormControl>
                            <Input {...field} placeholder="npx prisma migrate deploy" className="font-mono" />
                        </FormControl>
                        <FormMessage />
                    </FormItem>
                )}
            />
            <SwitchField
                control={form.control}
                name="preDeployBackup"
                label="Back up databases first"
                file={["preDeployBackup"]}
                description="Backs up the databases this App's variables reference before the command runs."
            />
        </SettingsFormCard>
    );
}
