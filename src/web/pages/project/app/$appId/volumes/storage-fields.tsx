import type { AppVolume } from "@prisma/client";
import type { UseFormReturn } from "react-hook-form";
import type { z } from "zod";
import type { appVolumeEditZodModel } from "@/shared/model/volume-edit.model";
import CheckboxFormField from "@/web/components/custom/checkbox-form-field";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { MegabytesInput } from "@/web/components/custom/resource-inputs";
import { FormControl } from "@/web/components/ui/form";
import { HelpHint } from "@/web/components/ui/help-hint";

type StorageForm = UseFormReturn<
    z.input<typeof appVolumeEditZodModel>,
    unknown,
    z.output<typeof appVolumeEditZodModel>
>;
type StorageFieldProps = { form: StorageForm; volume?: AppVolume };
const mountedByOptions = [
    { value: "one", label: "One replica" },
    { value: "all", label: "All replicas" },
];

export function StorageSizeFields({ form, volume }: StorageFieldProps) {
    const size = form.watch("size");
    return (
        <>
            <InputFormField
                control={form.control}
                name="containerMountPath"
                label={<>Mount path</>}
                inputProps={{ disabled: Boolean(volume?.stackVolumeName) }}
                description={volume?.stackVolumeName ? "Set by the imported Compose file." : undefined}
            />

            <LabeledFormField
                control={form.control}
                name="size"
                label={<>Storage size</>}
                render={({ field }) => (
                    <FormControl>
                        <MegabytesInput value={field.value} onChange={field.onChange} defaultUnit="GB" />
                    </FormControl>
                )}
            />

            {!volume?.sharedVolumeId && (
                <LabeledFormField
                    control={form.control}
                    name="maxSize"
                    label={
                        <StorageFieldLabel title="Grows to at most">
                            <p className="max-w-[350px]">
                                The Volume grows by itself before it is full, without a restart, while its Server has
                                room. Set it to the storage size to never grow.
                            </p>
                        </StorageFieldLabel>
                    }
                    labelProps={{ className: "flex items-center gap-2" }}
                    render={({ field }) => (
                        <FormControl>
                            <MegabytesInput value={field.value} onChange={field.onChange} defaultUnit="GB" />
                        </FormControl>
                    )}
                />
            )}

            {volume && Number(size) > volume.size && (
                <p className="text-copy-13 text-muted-foreground">The Volume grows when you save, without a restart.</p>
            )}
        </>
    );
}

export function StoragePolicyFields({ form, volume }: StorageFieldProps) {
    const sharedAccess = volume?.sharedAccess ?? form.watch("sharedAccess");
    const canBeShared = sharedAccess && !volume?.sharedVolumeId;

    return (
        <>
            <CheckboxFormField
                form={form}
                name="readOnly"
                label="Mount read-only"
                disabled={Boolean(volume?.stackVolumeName)}
            />

            <MountedByField form={form} volume={volume} />
            {canBeShared && <CheckboxFormField form={form} name="shareWithOtherApps" label="Other Apps can attach" />}
        </>
    );
}

/** One replica or all of them; fixed once the Volume exists. */
function MountedByField({ form, volume }: StorageFieldProps) {
    return (
        <LabeledFormField
            control={form.control}
            name="sharedAccess"
            label={
                <StorageFieldLabel title="Mounted by">
                    <p className="max-w-[350px]">
                        A Volume lives on one Server, and every Replica that mounts it runs there.
                        <br />
                        <br />
                        <b>All replicas</b> deploy without downtime.
                        <br />
                        <br />
                        <b>One replica</b> stops the App briefly on every deploy.
                        <br />
                        <br />
                        Can't be changed later.
                    </p>
                </StorageFieldLabel>
            }
            labelProps={{ className: "flex items-center gap-2" }}
            render={({ field }) => (
                <ChoiceSelect
                    value={field.value ? "all" : "one"}
                    options={mountedByOptions}
                    onValueChange={(value) => value && field.onChange(value === "all")}
                    disabled={!!volume}
                    formControl
                    triggerProps={{ "aria-label": "Mounted by" }}
                />
            )}
        />
    );
}

function StorageFieldLabel({ title, children }: { title: string; children: React.ReactNode }) {
    return (
        <>
            {title}
            <HelpHint label={`About ${title.toLowerCase()}`}>{children}</HelpHint>
        </>
    );
}
