import { IconCirclePlusFilled as Plus, IconTrashFilled as Trash } from "@tabler/icons-react";
import { type ComponentProps, useState } from "react";
import { useFieldArray } from "react-hook-form";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { Button } from "@/web/components/ui/button";
import { FormControl, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { cn } from "@/web/lib/utils/utils";
import { FieldLabel } from "../general/setting-fields";
import { FileMark } from "../managed-by-file";
import { commandJson, commandText, type HealthCheckForm, healthManagedFields } from "./health-check-form.utils";

type HealthFieldProps = { form: HealthCheckForm; readonly: boolean };
type TextFieldName = "path" | "httpPort" | "tcpPort";

function ProbeTextField({
    form,
    readonly,
    name,
    label,
    placeholder,
    type,
}: HealthFieldProps & { name: TextFieldName; label: string; placeholder: string; type?: "number" }) {
    return (
        <FormField
            control={form.control}
            name={name}
            render={({ field }) => (
                <FormItem>
                    <FieldLabel file={healthManagedFields[name]}>{label}</FieldLabel>
                    <FormControl>
                        <Input
                            {...field}
                            value={field.value ?? ""}
                            type={type}
                            placeholder={placeholder}
                            className="font-mono"
                            disabled={readonly}
                        />
                    </FormControl>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

export function HttpProbeFields({ form, readonly }: HealthFieldProps) {
    return (
        <>
            <div className="grid items-start gap-4 md:grid-cols-3">
                <ProbeTextField form={form} readonly={readonly} name="path" label="Path" placeholder="/healthz" />
                <ProbeTextField
                    form={form}
                    readonly={readonly}
                    name="httpPort"
                    label="Port"
                    placeholder="80"
                    type="number"
                />
                <FormField
                    control={form.control}
                    name="scheme"
                    render={({ field }) => (
                        <FormItem>
                            <FieldLabel file={healthManagedFields.scheme}>Scheme</FieldLabel>
                            <ChoiceSelect
                                value={field.value}
                                onValueChange={field.onChange}
                                disabled={readonly}
                                formControl
                                options={[
                                    { value: "HTTP", label: "HTTP" },
                                    { value: "HTTPS", label: "HTTPS" },
                                ]}
                            />
                        </FormItem>
                    )}
                />
            </div>
            <HttpHeaderFields form={form} readonly={readonly} />
        </>
    );
}

function HttpHeaderFields({ form, readonly }: HealthFieldProps) {
    const { fields, append, remove } = useFieldArray({ control: form.control, name: "headers" });
    const disabled = readonly;
    return (
        <div className="flex flex-col gap-3">
            <p className="flex items-center gap-2 text-label-14">
                Headers
                <FileMark fields={healthManagedFields.headers} />
            </p>
            {fields.map((item, index) => (
                <div key={item.id} className="flex items-start gap-2">
                    <HeaderInput
                        form={form}
                        name={`headers.${index}.name`}
                        label={`Header ${index + 1} name`}
                        placeholder="X-Custom-Header"
                        disabled={disabled}
                    />
                    <HeaderInput
                        form={form}
                        name={`headers.${index}.value`}
                        label={`Header ${index + 1} value`}
                        // People who can only read the App see header names; the values stay hidden.
                        placeholder={disabled ? "••••••••" : "value"}
                        disabled={disabled}
                    />
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        disabled={disabled}
                        onClick={() => remove(index)}
                        aria-label={`Remove header ${index + 1}`}
                    >
                        <Trash className="size-4" />
                    </Button>
                </div>
            ))}
            {!disabled && (
                <div>
                    <Button type="button" variant="outline" size="sm" onClick={() => append({ name: "", value: "" })}>
                        <Plus className="size-4" />
                        Add header
                    </Button>
                </div>
            )}
        </div>
    );
}

function HeaderInput({
    form,
    name,
    label,
    placeholder,
    disabled,
}: {
    form: HealthCheckForm;
    name: `headers.${number}.name` | `headers.${number}.value`;
    label: string;
    placeholder: string;
    disabled: boolean;
}) {
    return (
        <FormField
            control={form.control}
            name={name}
            render={({ field }) => (
                <FormItem className="flex-1">
                    <FormControl>
                        <Input {...field} aria-label={label} placeholder={placeholder} disabled={disabled} />
                    </FormControl>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

export function ExecProbeFields({ form }: { form: HealthCheckForm }) {
    return (
        <FormField
            control={form.control}
            name="execCommand"
            render={({ field }) => (
                <FormItem>
                    <FieldLabel file={healthManagedFields.execCommand} hint="Healthy when it exits 0.">
                        Command
                    </FieldLabel>
                    <FormControl>
                        <CommandInput
                            value={field.value}
                            onChange={field.onChange}
                            onBlur={field.onBlur}
                            disabled={field.disabled}
                        />
                    </FormControl>
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

/** Keeps the typed line while editing, so quoting a word does not reformat it under the cursor. */
function CommandInput({
    value,
    onChange,
    ...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange"> & {
    value: string | undefined;
    onChange: (value: string) => void;
}) {
    const [draft, setDraft] = useState<string>();
    return (
        <Input
            {...props}
            value={draft ?? commandText(value)}
            placeholder="pg_isready -U postgres"
            className="font-mono"
            onChange={(event) => {
                setDraft(event.target.value);
                onChange(commandJson(event.target.value));
            }}
            onBlur={(event) => {
                setDraft(undefined);
                props.onBlur?.(event);
            }}
        />
    );
}

export function TcpProbeFields({ form, readonly }: HealthFieldProps) {
    return (
        <div className="grid items-start gap-4 md:grid-cols-3">
            <ProbeTextField
                form={form}
                readonly={readonly}
                name="tcpPort"
                label="Port"
                placeholder="5432"
                type="number"
            />
        </div>
    );
}

export function HealthTimingFields({ form, readonly }: HealthFieldProps) {
    return (
        <div className="grid items-start gap-4 md:grid-cols-2">
            {healthTimingFields.map(({ name, label, unit }) => (
                <FormField
                    key={name}
                    control={form.control}
                    name={name}
                    render={({ field }) => (
                        <FormItem>
                            <FieldLabel file={healthManagedFields[name]}>{label}</FieldLabel>
                            <div className="relative">
                                <FormControl>
                                    <Input
                                        {...field}
                                        value={(field.value as number | string | undefined) ?? ""}
                                        type="number"
                                        min={name === "startPeriodSeconds" ? 0 : 1}
                                        className={cn("font-mono tabular-nums", unit && "pr-20")}
                                        disabled={readonly}
                                    />
                                </FormControl>
                                {unit && (
                                    <span
                                        aria-hidden="true"
                                        className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-copy-13 text-muted-foreground"
                                    >
                                        {unit}
                                    </span>
                                )}
                            </div>
                            <FormMessage />
                        </FormItem>
                    )}
                />
            ))}
        </div>
    );
}

const healthTimingFields: Array<{
    name: "periodSeconds" | "timeoutSeconds" | "failureThreshold" | "startPeriodSeconds" | "startIntervalSeconds";
    label: string;
    unit?: string;
}> = [
    { name: "periodSeconds", label: "Every", unit: "seconds" },
    { name: "timeoutSeconds", label: "Timeout", unit: "seconds" },
    { name: "failureThreshold", label: "Retries" },
    { name: "startPeriodSeconds", label: "Start period", unit: "seconds" },
    { name: "startIntervalSeconds", label: "Every, while starting", unit: "seconds" },
];
