import { type UseFormReturn, useWatch } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { RATE_LIMIT_PRESETS, type TrafficSettingsInput } from "@/shared/model/traffic-protection.model";
import { NumberFormField } from "@/web/components/custom/number-form-field";
import SelectFormField from "@/web/components/custom/select-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormDescription, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Textarea } from "@/web/components/ui/textarea";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import { FieldLabel, SwitchField } from "../general/setting-fields";
import { FileMark, useFileGuardedSave } from "../managed-by-file";
import { useAppSettingSave } from "../use-app-setting-save";

/** The App columns this card saves, which fastploy.yaml's `traffic` sets together. */
const TRAFFIC_FIELDS = [
    "rateLimit",
    "rateLimitAverage",
    "rateLimitPeriod",
    "rateLimitBurst",
    "rateLimitConcurrent",
    "allowedAddresses",
    "securityHeaders",
];

const preset = ({ average, burst, concurrent }: { average: number; burst: number; concurrent: number }) =>
    `${average} requests a second per visitor, bursts of ${burst}, ${concurrent} at once.`;

const rateLimitOptions = [
    { value: "OFF", label: "Off", hint: "Visitors may send any number of requests." },
    { value: "NORMAL", label: "Normal", hint: `${preset(RATE_LIMIT_PRESETS.NORMAL)} For pages that load many files.` },
    { value: "STRICT", label: "Strict", hint: `${preset(RATE_LIMIT_PRESETS.STRICT)} For sign-in forms and APIs.` },
    { value: "CUSTOM", label: "Custom", hint: "Your own rate, burst and cap on open requests." },
];

type TrafficValues = {
    rateLimit: string;
    rateLimitAverage?: number;
    rateLimitPeriod: string;
    rateLimitBurst?: number;
    rateLimitConcurrent?: number;
    /** One address or range per line, as people paste them. */
    allowedAddresses: string;
    securityHeaders: boolean;
};

function toSettings(values: TrafficValues): TrafficSettingsInput {
    return {
        rateLimit: values.rateLimit as TrafficSettingsInput["rateLimit"],
        rateLimitAverage: values.rateLimitAverage ?? null,
        rateLimitPeriod: values.rateLimitPeriod as TrafficSettingsInput["rateLimitPeriod"],
        rateLimitBurst: values.rateLimitBurst ?? null,
        rateLimitConcurrent: values.rateLimitConcurrent ?? null,
        allowedAddresses: values.allowedAddresses.split(/[\s,]+/).filter(Boolean),
        securityHeaders: values.securityHeaders,
    };
}

/** What the allowed addresses say, for an App's domains or a database's public access. */
const ADDRESS_COPY = {
    app: {
        label: "Only these addresses can open this App",
        hint: "Checked before Protection: a visitor needs an allowed address, then the password or team login. Through Cloudflare, the visitor's address is the one Cloudflare sends; requests that skip Cloudflare are refused.",
        refused: "403",
        owner: "App's",
    },
    database: {
        label: "Only these addresses can connect",
        hint: "Compared with the address each client connects from.",
        refused: "no connection",
        owner: "database's",
    },
};

/**
 * Who may reach the App and how much they may send: a rate limit per visitor, allowed addresses and security
 * headers. A database has allowed addresses alone, for its public access. All of it applies when saved.
 */
export default function TrafficProtectionSettings({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const guarded = useFileGuardedSave(app.id);
    const saveTrafficProtection = useAppSettingSave(appContracts.saveAppTrafficProtection, app.id);
    const database = app.appType !== "APP";
    const form = useSavedValuesForm<TrafficValues>(
        {
            rateLimit: app.rateLimit,
            rateLimitAverage: app.rateLimitAverage ?? undefined,
            rateLimitPeriod: app.rateLimitPeriod,
            rateLimitBurst: app.rateLimitBurst ?? undefined,
            rateLimitConcurrent: app.rateLimitConcurrent ?? undefined,
            allowedAddresses: app.allowedAddresses.join("\n"),
            securityHeaders: app.securityHeaders,
        },
        { disabled: readonly },
    );

    return (
        <SettingsFormCard
            title={database ? "Allowed addresses" : "Traffic protection"}
            form={form}
            save={(_state, values) => guarded(TRAFFIC_FIELDS, () => saveTrafficProtection(toSettings(values)))}
            saved="Traffic protection saved"
            editable={!readonly}
        >
            {!database && <RateLimitFields form={form} readonly={readonly} />}
            <AllowedAddressesField form={form} database={database} />
            {!database && (
                <SwitchField
                    control={form.control}
                    name="securityHeaders"
                    label="Security headers"
                    description="HSTS for a year, nosniff, a strict referrer policy and same-origin framing. Other sites can no longer show the App in a frame, and browsers keep to HTTPS for a year, even after you turn this off."
                />
            )}
        </SettingsFormCard>
    );
}

/** Off, a preset, or a custom rate with its burst and cap on open requests. */
function RateLimitFields({ form, readonly }: { form: UseFormReturn<TrafficValues>; readonly: boolean }) {
    const rateLimit = useWatch({ control: form.control, name: "rateLimit" });
    const hint = rateLimitOptions.find(({ value }) => value === rateLimit)?.hint;
    return (
        <>
            <div className="space-y-2">
                <div className="flex items-center gap-2">
                    <SegmentedControl
                        aria-label="Rate limit"
                        value={rateLimit}
                        onValueChange={(value) => form.setValue("rateLimit", value, { shouldDirty: true })}
                    >
                        {rateLimitOptions.map((option) => (
                            <SegmentedControlItem key={option.value} value={option.value} disabled={readonly}>
                                {option.label}
                            </SegmentedControlItem>
                        ))}
                    </SegmentedControl>
                    <FileMark fields={TRAFFIC_FIELDS} />
                </div>
                <p className="text-copy-13 text-muted-foreground">
                    {hint} Past the limit, visitors get 429. Each Server counts on its own, so a visitor that reaches
                    several Servers gets the limit on each.
                </p>
            </div>
            {rateLimit === "CUSTOM" && (
                <div className="grid items-start gap-4 md:grid-cols-2">
                    <NumberFormField control={form.control} name="rateLimitAverage" label="Requests" min={1} />
                    <SelectFormField
                        form={form}
                        name="rateLimitPeriod"
                        label="Per"
                        values={[
                            ["SECOND", "Second"],
                            ["MINUTE", "Minute"],
                        ]}
                    />
                    <NumberFormField
                        control={form.control}
                        name="rateLimitBurst"
                        label="Burst"
                        description="Requests a visitor may send at once before the rate applies. The rate unless set."
                        min={1}
                    />
                    <NumberFormField
                        control={form.control}
                        name="rateLimitConcurrent"
                        label="Open requests"
                        description="How many a visitor may have open at once. No cap unless set."
                        min={1}
                    />
                </div>
            )}
        </>
    );
}

function AllowedAddressesField({ form, database }: { form: UseFormReturn<TrafficValues>; database: boolean }) {
    const copy = ADDRESS_COPY[database ? "database" : "app"];
    return (
        <FormField
            control={form.control}
            name="allowedAddresses"
            render={({ field }) => (
                <FormItem>
                    <FieldLabel hint={copy.hint} file={database ? TRAFFIC_FIELDS : undefined}>
                        {copy.label}
                    </FieldLabel>
                    <FormControl>
                        <Textarea
                            {...field}
                            rows={3}
                            className="font-mono"
                            placeholder={"203.0.113.7\n198.51.100.0/24"}
                            spellCheck={false}
                        />
                    </FormControl>
                    <FormDescription>
                        One IPv4 or IPv6 address or range per line. Empty lets anyone in; others get {copy.refused}.
                        Apps on this Compute and its Servers can always connect. Also limits the {copy.owner} TCP/UDP
                        ports through the Compute firewall while its lockdown is on.
                    </FormDescription>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}
