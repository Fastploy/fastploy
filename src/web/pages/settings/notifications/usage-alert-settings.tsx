import { zodResolver } from "@hookform/resolvers/zod";
import {
    IconAlertCircleFilled,
    IconClockFilled,
    IconCpu,
    IconDeviceSdCardFilled,
    IconDiscFilled,
} from "@tabler/icons-react";
import type { ComponentType } from "react";
import { type Control, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import {
    MAX_USAGE_ALERT_MINUTES,
    USAGE_ALERTS,
    type UsageAlertKind,
    type UsageAlertRuleModel,
    type UsageAlertSettingsModel,
    usageAlertSettingsZodModel,
} from "@/shared/model/usage-alert.model";
import { FormControl, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Switch } from "@/web/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { cn } from "@/web/lib/utils/utils";
import { SetFormSection } from "../settings-parts";

const METRIC_ICON: Record<UsageAlertKind, ComponentType<{ "aria-hidden"?: boolean }>> = {
    SERVER_CPU_HIGH: IconCpu,
    SERVER_MEMORY_HIGH: IconDeviceSdCardFilled,
    SERVER_DISK_HIGH: IconDiscFilled,
    APP_CPU_HIGH: IconCpu,
    APP_MEMORY_HIGH: IconDeviceSdCardFilled,
    APP_SERVER_ERRORS: IconAlertCircleFilled,
    APP_SLOW_RESPONSES: IconClockFilled,
};

/** Which usage Alerts the Organization gets, at what level, and for how long usage must stay there. */
export default function UsageAlertSettings({ rules }: { rules: UsageAlertRuleModel[] }) {
    const form = useForm<UsageAlertSettingsModel>({
        resolver: zodResolver(usageAlertSettingsZodModel),
        defaultValues: { rules },
    });
    const save = useApiForm(appContracts.saveUsageAlertRules, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: () => toast.success("Usage Alerts saved"),
    });
    return (
        <SetFormSection
            id="usage-alerts"
            title={
                <>
                    Usage Alerts
                    <HelpHint label="How usage Alerts open">
                        An Alert opens when usage stays at or past a level for the minutes set here. It resolves once
                        usage falls under nine tenths of it.
                    </HelpHint>
                </>
            }
            description="Open an Alert when usage stays high."
            form={form}
            save={save}
            wide
        >
            <div className="list-group">
                <table className="st-thr">
                    <thead>
                        <tr>
                            <th>Usage</th>
                            <th>At or past</th>
                            <th>For</th>
                            <th>
                                <span className="sr-only">On</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {rules.map((rule, index) => (
                            <UsageAlertRow key={rule.kind} rule={rule} index={index} control={form.control} />
                        ))}
                    </tbody>
                </table>
            </div>
        </SetFormSection>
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
    const Icon = METRIC_ICON[rule.kind];
    const [enabled, threshold, minutes] = useWatch({
        control,
        name: [`rules.${index}.enabled`, `rules.${index}.threshold`, `rules.${index}.minutes`],
    });
    const unit = spec.unit === "%" ? "%" : " s";
    return (
        <tr className={cn(!enabled && "off")}>
            <td>
                <span className="st-metric">
                    <Icon aria-hidden />
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <span className="cursor-default">{spec.label}</span>
                        </TooltipTrigger>
                        <TooltipContent>
                            {threshold ?? "–"}
                            {unit} {spec.of} for {minutes ?? "–"} min
                        </TooltipContent>
                    </Tooltip>
                </span>
            </td>
            <td>
                <FormField
                    control={control}
                    name={`rules.${index}.threshold`}
                    render={({ field }) => (
                        <FormItem className="gap-0">
                            <span className="st-num-in">
                                <FormControl>
                                    <input
                                        {...field}
                                        value={field.value ?? ""}
                                        onChange={(event) => field.onChange(toNumber(event.target.value))}
                                        type="number"
                                        step="any"
                                        min={spec.min}
                                        max={spec.max}
                                        aria-label={`${spec.label} level`}
                                    />
                                </FormControl>
                                <span aria-hidden>{spec.unit}</span>
                            </span>
                            <FormMessage className="st-num-error" />
                        </FormItem>
                    )}
                />
            </td>
            <td>
                <FormField
                    control={control}
                    name={`rules.${index}.minutes`}
                    render={({ field }) => (
                        <FormItem className="gap-0">
                            <span className="st-num-in">
                                <FormControl>
                                    <input
                                        {...field}
                                        value={field.value ?? ""}
                                        onChange={(event) => field.onChange(toNumber(event.target.value))}
                                        type="number"
                                        min={1}
                                        max={MAX_USAGE_ALERT_MINUTES}
                                        aria-label={`${spec.label} minutes`}
                                    />
                                </FormControl>
                                <span aria-hidden>min</span>
                            </span>
                            <FormMessage className="st-num-error" />
                        </FormItem>
                    )}
                />
            </td>
            <td>
                <FormField
                    control={control}
                    name={`rules.${index}.enabled`}
                    render={({ field }) => (
                        <FormItem className="items-end">
                            <FormControl>
                                <Switch
                                    aria-label={`${spec.label} Alert`}
                                    checked={field.value}
                                    onCheckedChange={field.onChange}
                                />
                            </FormControl>
                        </FormItem>
                    )}
                />
            </td>
        </tr>
    );
}
