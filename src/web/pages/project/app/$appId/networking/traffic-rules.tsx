import type { UseFormReturn } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { TrafficRuleType } from "@/shared/model/traffic-rule.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { HelpHint } from "@/web/components/ui/help-hint";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import { useAppSettingSave } from "../use-app-setting-save";
import { ruleInForce, trafficRuleLabels } from "./traffic-rules.utils";

const options = Object.entries(trafficRuleLabels).map(([value, label]) => ({ value, label }));

type TrafficRulesValues = { inboundTraffic: TrafficRuleType; outboundTraffic: TrafficRuleType };

/** Who may connect to the App, and where it may connect. */
export default function TrafficRules({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const form = useSavedValuesForm<TrafficRulesValues>(
        {
            inboundTraffic: ruleInForce(app.inboundTraffic),
            outboundTraffic: ruleInForce(app.outboundTraffic),
        },
        { disabled: readonly },
    );
    const saveTrafficRules = useAppSettingSave(appContracts.saveAppTrafficRules, app.id);
    const save = (_state: unknown, values: TrafficRulesValues) => saveTrafficRules(values);

    return (
        <SettingsFormCard
            title="Traffic rules"
            form={form}
            save={save}
            saved="Traffic rules saved"
            savedDescription="They apply to the App's running containers at once."
            editable={!readonly}
            contentClassName="grid items-start gap-4 md:grid-cols-2"
        >
            <RuleField
                form={form}
                name="inboundTraffic"
                label="Inbound"
                hint="Internet means traffic through its domains. TCP/UDP ports stay reachable."
            />
            <RuleField
                form={form}
                name="outboundTraffic"
                label="Outbound"
                hint="Internet means public addresses only, not private networks."
            />
        </SettingsFormCard>
    );
}

function RuleField({
    form,
    name,
    label,
    hint,
}: {
    form: UseFormReturn<TrafficRulesValues>;
    name: keyof TrafficRulesValues;
    label: string;
    hint: string;
}) {
    return (
        <LabeledFormField
            control={form.control}
            name={name}
            labelProps={{ className: "flex items-center gap-2" }}
            label={
                <>
                    {label}
                    <HelpHint label={`About ${label.toLowerCase()} rules`}>{hint}</HelpHint>
                </>
            }
            render={({ field }) => (
                <ChoiceSelect
                    value={field.value}
                    onValueChange={field.onChange}
                    disabled={field.disabled}
                    options={options}
                    formControl
                    triggerProps={{ "aria-label": label }}
                />
            )}
        />
    );
}
