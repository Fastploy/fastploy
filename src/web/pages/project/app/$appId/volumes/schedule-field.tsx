import { type ReactNode, useState } from "react";
import type { ControllerProps, FieldPath, FieldValues } from "react-hook-form";
import { formatCron } from "@/shared/format/cron";
import { cronScheduleError } from "@/shared/utils/cron-schedule.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import {
    formatSchedule,
    parseSchedule,
    type ScheduleParts,
    type SchedulePreset,
    WEEKDAYS,
} from "./schedule-preset.utils";

const PRESETS: { value: SchedulePreset; label: string }[] = [
    { value: "hourly", label: "Hourly" },
    { value: "daily", label: "Daily" },
    { value: "weekly", label: "Weekly" },
    { value: "custom", label: "Custom" },
];
const WEEKDAY_OPTIONS = WEEKDAYS.map((label, index) => ({ value: String(index), label }));

/**
 * A cron schedule picked as Hourly, Daily at a time, Weekly on a day at a time, or typed as Custom. The form
 * keeps the cron string; an expression that matches no preset opens as Custom.
 */
export function ScheduleFormField<
    TValues extends FieldValues,
    TName extends FieldPath<TValues> = FieldPath<TValues>,
    TOutput = TValues,
>({
    label,
    accessory,
    disabled,
    ...props
}: Omit<ControllerProps<TValues, TName, TOutput>, "render"> & {
    label: string;
    /** Beside the label, such as a FileMark. */
    accessory?: ReactNode;
    disabled?: boolean;
}) {
    return (
        <FormField
            {...props}
            render={({ field }) => (
                <FormItem>
                    <FormLabel className="flex items-center gap-2">
                        {label}
                        {accessory}
                    </FormLabel>
                    <ScheduleInput
                        label={label}
                        value={field.value ?? ""}
                        onChange={field.onChange}
                        disabled={disabled}
                    />
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

function ScheduleInput({
    label,
    value,
    onChange,
    disabled,
}: {
    label: string;
    value: string;
    onChange: (cron: string) => void;
    disabled?: boolean;
}) {
    const [preset, setPreset] = useState(() => parseSchedule(value).preset);
    const { timeZone } = useDateFormat();
    const parts = parseSchedule(value);
    const choose = (next: SchedulePreset) => {
        setPreset(next);
        const cron = formatSchedule({ ...parts, preset: next });
        if (cron) onChange(cron);
    };
    const change = (patch: Partial<ScheduleParts>) => onChange(formatSchedule({ ...parts, preset, ...patch }) ?? value);
    const timed = preset === "daily" || preset === "weekly";
    return (
        <>
            <div className="flex flex-wrap items-center gap-2">
                <ChoiceSelect
                    formControl
                    value={preset}
                    options={PRESETS}
                    disabled={disabled}
                    onValueChange={(next) => next && choose(next as SchedulePreset)}
                    triggerProps={{ "aria-label": label, className: "w-28" }}
                />
                {preset === "weekly" && (
                    <>
                        <span className="text-copy-13 text-muted-foreground">on</span>
                        <ChoiceSelect
                            value={String(parts.weekday)}
                            options={WEEKDAY_OPTIONS}
                            disabled={disabled}
                            onValueChange={(next) => next && change({ weekday: Number(next) })}
                            triggerProps={{ "aria-label": "Weekday", className: "w-32" }}
                        />
                    </>
                )}
                {timed && (
                    <>
                        <span className="text-copy-13 text-muted-foreground">at</span>
                        <Input
                            type="time"
                            aria-label="Time"
                            className="w-28 tabular-nums"
                            value={parts.time}
                            disabled={disabled}
                            onChange={(event) => event.target.value && change({ time: event.target.value })}
                        />
                    </>
                )}
                {preset === "custom" && (
                    <Input
                        aria-label="Cron expression"
                        className="w-44 font-mono"
                        placeholder="0 3 * * *"
                        value={value}
                        disabled={disabled}
                        onChange={(event) => onChange(event.target.value)}
                    />
                )}
            </div>
            {preset !== "hourly" && <FormDescription>{hint(preset, value, timeZone)}</FormDescription>}
        </>
    );
}

/** One line under the field: UTC for the presets, the typed expression in words for Custom. */
function hint(preset: SchedulePreset, value: string, timeZone: string) {
    if (preset !== "custom") return "Times in UTC.";
    if (cronScheduleError(value)) return "Five fields in UTC: minute, hour, day of month, month, day of week.";
    const words = formatCron(value, timeZone);
    return words.endsWith("(UTC)") ? "Times in UTC." : words;
}
