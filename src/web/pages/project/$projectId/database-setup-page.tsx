import { zodResolver } from "@hookform/resolvers/zod";
import { IconArrowLeft as ArrowLeft } from "@tabler/icons-react";
import { useMemo } from "react";
import { type UseFormReturn, useForm } from "react-hook-form";
import type { TemplateOption } from "@/shared/model/app-template.model";
import { ActionForm } from "@/web/components/custom/action-form";
import { MegabytesInput } from "@/web/components/custom/resource-inputs";
import { formatCores, formatMegabytes } from "@/web/components/custom/resource-inputs.utils";
import { ResourceSlider } from "@/web/components/custom/resource-slider";
import {
    CPU_MARKS,
    MEMORY_MARKS,
    shortCores,
    shortMegabytes,
    sliderMarks,
} from "@/web/components/custom/resource-slider.utils";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { type DatabaseSetup, databaseSetupDefaults, databaseSetupSchema, versionDetail } from "./database-setup.utils";

type SetupForm = UseFormReturn<DatabaseSetup>;

const cpuText = (value: number | null) => (value === null ? "None" : `${formatCores(value)} CPU`);
const memoryText = (value: number | null) => (value === null ? "None" : formatMegabytes(value));

/**
 * The New menu's step after a database: its version by name and its size, each set to what most databases need, so
 * Enter adds it as it is. Everything here changes later in the database's Scale and Storage settings, except the
 * version, which only PostgreSQL upgrades.
 */
export function DatabaseSetupPage({
    template,
    busy,
    back,
    add,
}: {
    template: TemplateOption;
    busy: boolean;
    back: () => void;
    add: (setup: DatabaseSetup) => Promise<void>;
}) {
    const schema = useMemo(() => databaseSetupSchema(template), [template]);
    const form: SetupForm = useForm<DatabaseSetup>({
        resolver: zodResolver(schema),
        defaultValues: databaseSetupDefaults(template),
    });
    return (
        <ActionForm form={form} action={add} className="flex min-h-0 flex-col">
            <div className="flex items-center gap-2 px-2 pt-2">
                <Button type="button" variant="ghost" size="sm" className="h-7 gap-2 px-2" onClick={back}>
                    <ArrowLeft className="size-4" />
                    {template.name}
                </Button>
            </div>
            <DialogBody className="mt-2 max-h-[min(480px,60vh)] space-y-6 px-4 py-4">
                <VersionField form={form} template={template} />
                <ReservationField
                    form={form}
                    name="cpuReservation"
                    label="CPU"
                    base={CPU_MARKS}
                    format={cpuText}
                    tick={shortCores}
                />
                <ReservationField
                    form={form}
                    name="memoryReservation"
                    label="Memory"
                    base={MEMORY_MARKS}
                    format={memoryText}
                    tick={shortMegabytes}
                    description="Both are reserved on its Server; it uses more when the Server has room."
                />
                <VolumeField form={form} template={template} />
            </DialogBody>
            <DialogFooter className="px-4 pt-3 pb-3">
                <p className="mr-auto text-copy-13 text-muted-foreground max-md:hidden">
                    It deploys as soon as it's added.
                </p>
                {/* The step opens on its button, so Enter adds the database as it is set. */}
                <SubmitButton pending={busy} autoFocus>
                    Add {template.name}
                </SubmitButton>
            </DialogFooter>
        </ActionForm>
    );
}

/** The versions by name; with only one there is nothing to choose, so it only says which. */
function VersionField({ form, template }: { form: SetupForm; template: TemplateOption }) {
    const { versions } = template;
    const chosen = versions.find(({ value }) => value === form.watch("version")) ?? versions[0];
    if (!chosen) return null;
    return (
        <FormField
            control={form.control}
            name="version"
            render={({ field }) => (
                <FormItem>
                    <FormLabel>Version</FormLabel>
                    {versions.length > 1 ? (
                        <SegmentedControl
                            aria-label="Version"
                            className="w-fit"
                            value={field.value}
                            onValueChange={field.onChange}
                        >
                            {versions.map(({ value, label }) => (
                                <SegmentedControlItem key={value} value={value}>
                                    {label}
                                </SegmentedControlItem>
                            ))}
                        </SegmentedControl>
                    ) : (
                        <p className="text-label-14 text-foreground">{chosen.label}</p>
                    )}
                    <FormDescription>{versionDetail(chosen, versions)}</FormDescription>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

/** CPU or memory reserved on the database's Server, on the stops the Scale settings use. */
function ReservationField({
    form,
    name,
    label,
    base,
    format,
    tick,
    description,
}: {
    form: SetupForm;
    name: "cpuReservation" | "memoryReservation";
    label: string;
    base: number[];
    format: (value: number | null) => string;
    tick: (value: number) => string;
    description?: string;
}) {
    const marks = sliderMarks(base, form.formState.defaultValues?.[name], form.watch(name));
    return (
        <FormField
            control={form.control}
            name={name}
            render={({ field }) => (
                <FormItem>
                    <div className="flex items-center justify-between gap-3">
                        <FormLabel>{label}</FormLabel>
                        <span className="font-mono text-label-14 tabular-nums">{format(field.value)}</span>
                    </div>
                    <FormControl>
                        <ResourceSlider
                            marks={marks}
                            value={field.value}
                            onChange={field.onChange}
                            format={format}
                            tick={tick}
                        />
                    </FormControl>
                    {description && <FormDescription>{description}</FormDescription>}
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

function VolumeField({ form, template }: { form: SetupForm; template: TemplateOption }) {
    return (
        <FormField
            control={form.control}
            name="volumeSize"
            render={({ field }) => (
                <FormItem>
                    <FormLabel>Volume size</FormLabel>
                    <FormControl>
                        <MegabytesInput
                            value={field.value}
                            onChange={(megabytes) => field.onChange(megabytes ?? 0)}
                            defaultUnit="GB"
                        />
                    </FormControl>
                    <FormDescription>
                        Reserved for its data on its Server, at least {formatMegabytes(template.minimumVolumeSize)}. It
                        can grow later.
                    </FormDescription>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}
