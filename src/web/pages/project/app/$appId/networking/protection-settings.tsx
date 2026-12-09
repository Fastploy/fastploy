import { useWatch } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import { FileMark, useFileGuardedSave } from "../managed-by-file";
import { useAppSettingSave } from "../use-app-setting-save";
import BasicAuth from "./basic-auth";

const protectionOptions = [
    { value: "NONE", label: "Off", hint: "Anyone with the domain can open it." },
    { value: "PASSWORD", label: "Password", hint: "Visitors sign in with one of the logins below." },
    { value: "TEAM", label: "Team", hint: "Only members who can see this App in Fastploy can open it." },
];

/** Who reaches the App's domains: anyone, people with a login, or the App's team through Fastploy. */
export default function ProtectionSettings({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const guarded = useFileGuardedSave(app.id);
    const saveProtection = useAppSettingSave(appContracts.saveAppProtection, app.id);
    const form = useSavedValuesForm<{ protection: string }>({ protection: app.protection });
    const selected = useWatch({ control: form.control, name: "protection" });
    const hint = protectionOptions.find(({ value }) => value === selected)?.hint;

    return (
        <SettingsFormCard
            title="Protection"
            form={form}
            save={(_state, { protection }) => guarded(["protection"], () => saveProtection({ protection }))}
            saved="Protection saved"
            editable={!readonly}
        >
            <div className="space-y-2">
                <div className="flex items-center gap-2">
                    <SegmentedControl
                        aria-label="Protection"
                        value={selected}
                        onValueChange={(value) => form.setValue("protection", value, { shouldDirty: true })}
                    >
                        {protectionOptions.map((option) => (
                            <SegmentedControlItem key={option.value} value={option.value} disabled={readonly}>
                                {option.label}
                            </SegmentedControlItem>
                        ))}
                    </SegmentedControl>
                    <FileMark fields={["protection"]} />
                </div>
                <p className="text-copy-13 text-muted-foreground">{hint}</p>
            </div>
            {selected === "PASSWORD" && <BasicAuth app={app} readonly={readonly} />}
        </SettingsFormCard>
    );
}
