import type { Control } from "react-hook-form";
import type { ServerTargetValues } from "@/shared/model/server-target-edit.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";

/** The Servers that can take the Volumes, each with the room it has left. */
export function ServerTargetField({
    control,
    label,
    targets,
}: {
    control: Control<ServerTargetValues>;
    label: string;
    targets: { id: string; name: string; roomBytes: number | null }[];
}) {
    return (
        <LabeledFormField
            control={control}
            name="serverId"
            label={label}
            render={({ field }) => (
                <ChoiceSelect
                    value={field.value || undefined}
                    onValueChange={field.onChange}
                    formControl
                    placeholder="Choose a Server"
                    options={targets.map(({ id, name, roomBytes }) => ({
                        value: id,
                        label: `${name} · ${SizeConverter.convertBytesToReadableSize(Math.max(roomBytes ?? 0, 0))} free`,
                    }))}
                />
            )}
        />
    );
}
