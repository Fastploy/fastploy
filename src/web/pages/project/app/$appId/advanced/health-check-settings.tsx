import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { healthCheckZodModel } from "@/shared/model/health-check.model";
import { deployToApply } from "@/shared/settings/field-behaviour";
import { RareSetting } from "@/web/components/custom/settings-filter";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import type { AppSettingsProps } from "../app-settings.types";
import { deployNowAction } from "../deploy-now";
import { Subsection, SwitchField } from "../general/setting-fields";
import { useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";
import { useAppSettingSave } from "../use-app-setting-save";
import { getHealthCheckDefaults, hasCustomTiming, healthManagedFields } from "./health-check-form.utils";
import { ExecProbeFields, HealthTimingFields, HttpProbeFields, TcpProbeFields } from "./health-check-probe-fields";

export default function HealthCheckSettings({ app, readonly }: AppSettingsProps) {
    const guarded = useFileGuardedSave(app.id);
    const saveHealthCheck = useAppSettingSave(appContracts.saveAppHealthCheck, app.id);
    const form = useSavedValuesForm<z.input<typeof healthCheckZodModel>, unknown, z.output<typeof healthCheckZodModel>>(
        getHealthCheckDefaults(app),
        { resolver: zodResolver(healthCheckZodModel), disabled: readonly },
    );

    const enabled = form.watch("enabled");
    const probeTypeWatch = form.watch("probeType");

    return (
        <SettingsFormCard
            title="Health check"
            form={form}
            save={(_state, values) =>
                guarded(changedFields(form.formState.dirtyFields, healthManagedFields), () => saveHealthCheck(values))
            }
            saved="Health check saved"
            savedDescription={deployToApply}
            savedAction={deployNowAction(app.id)}
            editable={!readonly}
            contentClassName="space-y-6"
        >
            <SwitchField
                control={form.control}
                name="enabled"
                label="Check health"
                hint="Without one, traffic starts once the port accepts connections."
                file={healthManagedFields.enabled}
            />

            {enabled && (
                <>
                    <Tabs
                        value={probeTypeWatch}
                        onValueChange={(value) => {
                            if (value === "HTTP" || value === "TCP" || value === "EXEC")
                                form.setValue("probeType", value, { shouldDirty: true });
                        }}
                        className="w-full"
                    >
                        <TabsList variant="segmented" aria-label="Check type">
                            <TabsTrigger value="HTTP" disabled={readonly}>
                                HTTP
                            </TabsTrigger>
                            <TabsTrigger value="TCP" disabled={readonly}>
                                TCP
                            </TabsTrigger>
                            <TabsTrigger value="EXEC" disabled={readonly}>
                                Command
                            </TabsTrigger>
                        </TabsList>

                        <TabsContent value="HTTP" className="space-y-4">
                            <HttpProbeFields form={form} readonly={readonly} />
                        </TabsContent>
                        <TabsContent value="EXEC" className="space-y-4">
                            <ExecProbeFields form={form} />
                        </TabsContent>
                        <TabsContent value="TCP" className="space-y-4">
                            <TcpProbeFields form={form} readonly={readonly} />
                        </TabsContent>
                    </Tabs>

                    <RareSetting
                        terms="Health check timing, interval, timeout, retries, start period"
                        set={hasCustomTiming(app)}
                    >
                        <Subsection title="Timing">
                            <HealthTimingFields form={form} readonly={readonly} />
                        </Subsection>
                    </RareSetting>
                </>
            )}
        </SettingsFormCard>
    );
}
