import { zodResolver } from "@hookform/resolvers/zod";
import { type Control, useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import {
    MAX_USAGE_ALERT_MINUTES,
    USAGE_ALERTS,
    type UsageAlertRuleModel,
    type UsageAlertSettingsModel,
    usageAlertSettingsZodModel,
} from "@/shared/model/usage-alert.model";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { Switch } from "@/web/components/ui/switch";
import { useApiForm } from "@/web/lib/api/use-api-form";

/** Which usage Alerts the Organization gets, at what level, and for how long usage must stay there. */
export default function UsageAlertSettings({ rules }: { rules: UsageAlertRuleModel[] }) {
    const form = useForm<UsageAlertSettingsModel>({
        resolver: zodResolver(usageAlertSettingsZodModel),
        defaultValues: { rules },
    });
    const save = useApiForm(appContracts.saveUsageAlertRules, { form, input: (values) => ({ body: values }) });
    return (
        <SettingsFormCard
            title="Usage Alerts"
            description="An Alert opens when usage stays at or past a level for the minutes set here, and resolves once it falls under nine tenths of it."
            form={form}
            mutation={save}
            saved="Usage Alerts saved"
        >
            <div className="divide-y rounded-lg border">
                {rules.map((rule, index) => (
                    <UsageAlertRow key={rule.kind} rule={rule} index={index} control={form.control} />
                ))}
            </div>
        </SettingsFormCard>
    );
}

/** An emptied field stays empty, and fails validation, instead of turning into 0. */
function toNumber(value: string) {
    return value === "" ? undefined : Number(value);
}

function UsageAlertRow({
    rule,
    index,
    control,
}: {
    rule: UsageAlertRuleModel;
    index: number;
    control: Control<UsageAlertSettingsModel>;
}) {
    const spec = USAGE_ALERTS[rule.kind];
    return (
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 p-4">
            <FormField
                control={control}
                name={`rules.${index}.enabled`}
                render={({ field }) => (
                    <FormItem className="flex-row items-center gap-3">
                        <FormControl>
                            <Switch checked={field.value} onCheckedChange={field.onChange} />
                        </FormControl>
                        <FormLabel>{spec.label}</FormLabel>
                    </FormItem>
                )}
            />
            <div className="flex flex-wrap items-start gap-x-2 gap-y-1 text-copy-14 text-muted-foreground">
                <FormField
                    control={control}
                    name={`rules.${index}.threshold`}
                    render={({ field }) => (
                        <FormItem>
                            <div className="flex items-center gap-2">
                                <FormControl>
                                    <Input
                                        {...field}
                                        onChange={(event) => field.onChange(toNumber(event.target.value))}
                                        type="number"
                                        step="any"
                                        min={spec.min}
                                        max={spec.max}
                                        className="w-20"
                                        aria-label={`${spec.label} level`}
                                    />
                                </FormControl>
                                <span>
                                    {spec.unit === "%" ? "%" : "s"} {spec.of}
                                </span>
                            </div>
                            <FormMessage />
                        </FormItem>
                    )}
                />
                <FormField
                    control={control}
                    name={`rules.${index}.minutes`}
                    render={({ field }) => (
                        <FormItem>
                            <div className="flex items-center gap-2">
                                <span>for</span>
                                <FormControl>
                                    <Input
                                        {...field}
                                        onChange={(event) => field.onChange(toNumber(event.target.value))}
                                        type="number"
                                        min={1}
                                        max={MAX_USAGE_ALERT_MINUTES}
                                        className="w-16"
                                        aria-label={`${spec.label} minutes`}
                                    />
                                </FormControl>
                                <span>min</span>
                            </div>
                            <FormMessage />
                        </FormItem>
                    )}
                />
            </div>
        </div>
    );
}
