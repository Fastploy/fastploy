import { zodResolver } from "@hookform/resolvers/zod";
import { IconSparklesFilled as Sparkles } from "@tabler/icons-react";
import type { UseFormReturn } from "react-hook-form";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { type AppResourceLimitsModel, appResourceLimitsZodModel } from "@/shared/model/app-resource-limits.model";
import type { FieldId } from "@/shared/settings/field-behaviour";
import { CoresInput, MegabytesInput } from "@/web/components/custom/resource-inputs";
import { formatCores, formatMegabytes } from "@/web/components/custom/resource-inputs.utils";
import { ResourceSlider } from "@/web/components/custom/resource-slider";
import {
    CPU_MARKS,
    MEMORY_MARKS,
    shortCores,
    shortMegabytes,
    sliderMarks,
} from "@/web/components/custom/resource-slider.utils";
import { RareSetting, Setting } from "@/web/components/custom/settings-filter";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import { cn } from "@/web/lib/utils/utils";
import type { AppSettingsProps } from "../app-settings.types";
import { deployNowAction } from "../deploy-now";
import { FileMark, useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";
import { useAppSettingSave } from "../use-app-setting-save";
import { FieldLabel } from "./setting-fields";
import { useResourceSuggestions } from "./use-resource-suggestions";

type ResourceForm = UseFormReturn<
    z.input<typeof appResourceLimitsZodModel>,
    unknown,
    z.output<typeof appResourceLimitsZodModel>
>;

/** Replicas, autoscaling and placement: only an App runs more than one Replica. */
const REPLICA_FIELDS: FieldId[] = [
    "replicas",
    "autoscalingEnabled",
    "autoscalingMinReplicas",
    "autoscalingMaxReplicas",
    "autoscalingCpuUtilization",
    "availabilityMode",
];
const RESOURCE_FIELDS = (Object.keys(appResourceLimitsZodModel.shape) as FieldId[]).filter(
    (field) => !REPLICA_FIELDS.includes(field),
);

/**
 * One App's Scale: its Replicas (a fixed count or autoscaling, and placement), then the CPU and memory each Replica
 * gets. A database runs one Replica, so its Scale is CPU and memory only.
 */
export default function GeneralAppResourceLimits({
    app,
    readonly,
    serverCount,
}: AppSettingsProps & {
    /** The Servers of the App's Compute. */
    serverCount: number;
}) {
    const guarded = useFileGuardedSave(app.id);
    const saveResourceLimits = useAppSettingSave(appContracts.saveAppResourceLimits, app.id);
    const form: ResourceForm = useSavedValuesForm(
        {
            memoryReservation: app.memoryReservation,
            memoryLimit: app.memoryLimit,
            cpuReservation: app.cpuReservation,
            cpuLimit: app.cpuLimit,
            replicas: app.replicas,
            autoscalingEnabled: app.autoscalingEnabled,
            autoscalingMinReplicas: app.autoscalingMinReplicas,
            autoscalingMaxReplicas: app.autoscalingMaxReplicas,
            autoscalingCpuUtilization: app.autoscalingCpuUtilization,
            availabilityMode: app.availabilityMode as AppResourceLimitsModel["availabilityMode"],
        },
        { resolver: zodResolver(appResourceLimitsZodModel), disabled: readonly },
    );
    const replicas = app.appType === "APP";

    return (
        <SettingsFormCard
            title="Scale"
            form={form}
            save={(_state, values) =>
                guarded(changedFields(form.formState.dirtyFields), () => saveResourceLimits(values))
            }
            saved="Scale saved"
            fields={replicas ? [...REPLICA_FIELDS, ...RESOURCE_FIELDS] : RESOURCE_FIELDS}
            savedAction={deployNowAction(app.id)}
            editable={!readonly}
            contentClassName="space-y-6"
        >
            {replicas && (
                <ReplicaFields
                    form={form}
                    readonly={readonly}
                    placement={serverCount > 1 || app.availabilityMode === "REQUIRE_SPREADING"}
                />
            )}
            <ResourceFields app={app} form={form} readonly={readonly} />
        </SettingsFormCard>
    );
}

/** CPU and memory reserved for each Replica, with suggestions from what it used, and the cap under its own fold. */
function ResourceFields({
    app,
    form,
    readonly,
}: {
    app: AppSettingsProps["app"];
    form: ResourceForm;
    readonly: boolean;
}) {
    const { suggestedMemoryMb, suggestedCpuMillicores } = useResourceSuggestions(app.id);
    return (
        <>
            <Setting terms="CPU">
                <ResourceSliderField
                    form={form}
                    name="cpuReservation"
                    label="CPU"
                    hint="Cores reserved for each replica."
                    base={CPU_MARKS}
                    saved={app.cpuReservation}
                    suggestion={suggestedCpuMillicores}
                    format={(value) => (value === null ? "None" : `${formatCores(value)} CPU`)}
                    tick={shortCores}
                    readonly={readonly}
                />
            </Setting>
            <Setting terms="Memory, RAM">
                <ResourceSliderField
                    form={form}
                    name="memoryReservation"
                    label="Memory"
                    hint="Memory reserved for each replica."
                    base={MEMORY_MARKS}
                    saved={app.memoryReservation}
                    suggestion={suggestedMemoryMb}
                    format={(value) => (value === null ? "None" : formatMegabytes(value))}
                    tick={shortMegabytes}
                    readonly={readonly}
                />
            </Setting>
            <RareSetting terms="CPU cap, memory cap, limit" set={app.cpuLimit != null || app.memoryLimit != null}>
                <CapFields form={form} />
            </RareSetting>
        </>
    );
}

/**
 * A fixed number of replicas, or a range autoscaling moves within. Placement shows where there are Servers to spread
 * over, or where it requires them, so a lone Server's App can drop the requirement.
 */
function ReplicaFields({ form, readonly, placement }: { form: ResourceForm; readonly: boolean; placement: boolean }) {
    const autoscaling = form.watch("autoscalingEnabled");
    return (
        <Setting terms="Replicas, autoscale, autoscaling, replica placement">
            <div className="space-y-4">
                <div className="flex items-center gap-2">
                    <SegmentedControl
                        aria-label="Replica mode"
                        value={autoscaling ? "autoscale" : "fixed"}
                        onValueChange={(mode) =>
                            form.setValue("autoscalingEnabled", mode === "autoscale", { shouldDirty: true })
                        }
                    >
                        <SegmentedControlItem value="fixed" disabled={readonly}>
                            Fixed
                        </SegmentedControlItem>
                        <SegmentedControlItem value="autoscale" disabled={readonly}>
                            Autoscale
                        </SegmentedControlItem>
                    </SegmentedControl>
                    <FileMark fields={["autoscalingEnabled"]} />
                </div>
                {autoscaling ? (
                    <div className="grid items-start gap-4 md:grid-cols-3">
                        <NumberField form={form} name="autoscalingMinReplicas" label="Min replicas" />
                        <NumberField form={form} name="autoscalingMaxReplicas" label="Max replicas" />
                        <NumberField
                            form={form}
                            name="autoscalingCpuUtilization"
                            label="CPU target (%)"
                            hint="Every 15 seconds, adds replicas when average CPU use passes this share of the CPU reserved, and removes them after 5 minutes below it."
                        />
                    </div>
                ) : (
                    <div className="grid items-start gap-4 md:grid-cols-3">
                        <NumberField form={form} name="replicas" label="Replicas" />
                    </div>
                )}
                {placement && (
                    <FormField
                        control={form.control}
                        name="availabilityMode"
                        render={({ field }) => (
                            <FormItem>
                                <FieldLabel>Replica placement</FieldLabel>
                                <Select value={field.value} onValueChange={field.onChange} disabled={field.disabled}>
                                    <FormControl>
                                        <SelectTrigger className="md:w-72">
                                            <SelectValue />
                                        </SelectTrigger>
                                    </FormControl>
                                    <SelectContent>
                                        <SelectItem value="STANDARD">Standard</SelectItem>
                                        <SelectItem value="PREFER_SPREADING">Prefer separate Servers</SelectItem>
                                        <SelectItem value="REQUIRE_SPREADING">Require separate Servers</SelectItem>
                                    </SelectContent>
                                </Select>
                            </FormItem>
                        )}
                    />
                )}
            </div>
        </Setting>
    );
}

function NumberField({
    form,
    name,
    label,
    hint,
}: {
    form: ResourceForm;
    name: "replicas" | "autoscalingMinReplicas" | "autoscalingMaxReplicas" | "autoscalingCpuUtilization";
    label: string;
    hint?: string;
}) {
    return (
        <FormField
            control={form.control}
            name={name}
            render={({ field }) => (
                <FormItem>
                    <FieldLabel file={[name]} hint={hint}>
                        {label}
                    </FieldLabel>
                    <FormControl>
                        <Input
                            {...field}
                            type="number"
                            min={1}
                            value={(field.value as number | string | undefined) ?? ""}
                            className="font-mono tabular-nums"
                        />
                    </FormControl>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

/** CPU or memory reserved for each replica, on a slider that snaps to common sizes. */
function ResourceSliderField({
    form,
    name,
    label,
    hint,
    base,
    saved,
    suggestion,
    format,
    tick,
    readonly,
}: {
    form: ResourceForm;
    name: "cpuReservation" | "memoryReservation";
    label: string;
    hint: string;
    base: number[];
    saved?: number | null;
    suggestion?: number;
    format: (value: number | null) => string;
    tick: (value: number) => string;
    readonly: boolean;
}) {
    const current = form.watch(name);
    const marks = sliderMarks(base, saved, current);
    return (
        <FormField
            control={form.control}
            name={name}
            render={({ field }) => (
                <FormItem>
                    <div className="flex min-w-0 items-center justify-between gap-3">
                        <FieldLabel file={[name]} hint={hint}>
                            {label}
                        </FieldLabel>
                        <div className="flex shrink-0 items-center gap-3">
                            {!readonly && suggestion !== undefined && (
                                <Suggestion
                                    label={format(suggestion)}
                                    onApply={() => form.setValue(name, suggestion, { shouldDirty: true })}
                                />
                            )}
                            <span
                                className={cn(
                                    "font-mono text-label-14 tabular-nums",
                                    typeof field.value === "number" ? "text-foreground" : "text-muted-foreground",
                                )}
                            >
                                {format(typeof field.value === "number" ? field.value : null)}
                            </span>
                        </div>
                    </div>
                    <FormControl>
                        <ResourceSlider
                            marks={marks}
                            value={field.value}
                            onChange={field.onChange}
                            format={format}
                            tick={tick}
                            disabled={readonly}
                        />
                    </FormControl>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

/** The usage-based suggestion beside a label; clicking it fills the field. */
function Suggestion({ label, onApply }: { label: string; onApply: () => void }) {
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    onClick={onApply}
                    className="inline-flex shrink-0 items-center gap-1 rounded-sm text-label-12 text-muted-foreground outline-none transition-colors duration-fast hover:text-foreground focus-visible:focus-ring"
                >
                    <Sparkles className="size-3 text-info" aria-hidden="true" />
                    Use {label}
                </button>
            </TooltipTrigger>
            <TooltipContent>
                <p>Suggested from what the replicas use now</p>
            </TooltipContent>
        </Tooltip>
    );
}

/** The most each replica may use; empty for no cap. */
function CapFields({ form }: { form: ResourceForm }) {
    return (
        <div className="grid items-start gap-4 md:grid-cols-2">
            <FormField
                control={form.control}
                name="cpuLimit"
                render={({ field }) => (
                    <FormItem>
                        <FieldLabel file={["cpuLimit"]}>CPU cap (cores)</FieldLabel>
                        <FormControl>
                            <CoresInput
                                value={field.value}
                                onChange={field.onChange}
                                disabled={field.disabled}
                                placeholder="No cap"
                                className="font-mono tabular-nums"
                            />
                        </FormControl>
                        <FormMessage />
                    </FormItem>
                )}
            />
            <FormField
                control={form.control}
                name="memoryLimit"
                render={({ field }) => (
                    <FormItem>
                        <FieldLabel file={["memoryLimit"]}>Memory cap</FieldLabel>
                        <FormControl>
                            <MegabytesInput
                                value={field.value}
                                onChange={field.onChange}
                                disabled={field.disabled}
                                placeholder="No cap"
                            />
                        </FormControl>
                        <FormMessage />
                    </FormItem>
                )}
            />
        </div>
    );
}
