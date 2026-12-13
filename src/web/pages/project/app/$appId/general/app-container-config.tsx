import { zodResolver } from "@hookform/resolvers/zod";
import { IconPlus as Plus, IconTrash as Trash2 } from "@tabler/icons-react";
import { type UseFormReturn, useFieldArray } from "react-hook-form";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { appContainerConfigZodModel, containerCommandText } from "@/shared/model/app-container-config.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { stopSignalZodModel } from "@/shared/model/stop-signal.model";
import { deployToApply } from "@/shared/settings/field-behaviour";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { Button } from "@/web/components/ui/button";
import { FormControl, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import type { AppSettingsProps } from "../app-settings.types";
import { deployNowAction } from "../deploy-now";
import { FileMark, useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";
import { useAppSettingSave } from "../use-app-setting-save";
import { Disclosure, FieldLabel, SwitchField } from "./setting-fields";

/** The saved arguments, a JSON list of words; anything else, which only a broken write leaves, shows none. */
function savedArgs(json: string | null | undefined): string[] {
    try {
        const args: unknown = JSON.parse(json || "[]");
        return Array.isArray(args) && args.every((arg) => typeof arg === "string") ? args : [];
    } catch {
        return [];
    }
}

/** The values the form starts from: what the App has saved. */
function savedContainerConfig(app: AppExtendedModel) {
    return {
        containerCommand: containerCommandText(app),
        containerArgs: savedArgs(app.containerArgs).map((value) => ({ value })),
        securityContextRunAsUser: app.securityContextRunAsUser ?? null,
        securityContextRunAsGroup: app.securityContextRunAsGroup ?? null,
        securityContextFsGroup: app.securityContextFsGroup ?? null,
        securityContextPrivileged: app.securityContextPrivileged ?? false,
        stopSignal: stopSignalZodModel.safeParse(app.stopSignal).data ?? null,
        stopGracePeriodSeconds: app.stopGracePeriodSeconds ?? null,
    };
}

/** The App fields fastploy.yaml's `command` sets, which the form edits as one Command. */
const COMMAND_FIELDS = { containerCommand: ["containerCommand", "containerEntrypointJson"] };

type ContainerConfigForm = UseFormReturn<
    z.input<typeof appContainerConfigZodModel>,
    unknown,
    z.output<typeof appContainerConfigZodModel>
>;

/**
 * The command and arguments the App starts with, when they differ from the image's, and the folded "Run as"
 * settings. One form, so one save never sends another card's stale values.
 */
export default function GeneralAppContainerConfig({
    app,
    readonly,
    privilegedAllowed = false,
}: AppSettingsProps & {
    /** Whether the platform runs privileged Apps (FP_ENABLE_PRIVILEGED_APPS). */
    privilegedAllowed?: boolean;
}) {
    const guarded = useFileGuardedSave(app.id);
    const saveContainerConfig = useAppSettingSave(appContracts.saveAppContainerConfig, app.id);
    const form: ContainerConfigForm = useSavedValuesForm(savedContainerConfig(app), {
        resolver: zodResolver(appContainerConfigZodModel),
        disabled: readonly,
    });

    return (
        <SettingsFormCard
            title="Start command"
            form={form}
            save={(_state, values) =>
                guarded(changedFields(form.formState.dirtyFields, COMMAND_FIELDS), () => saveContainerConfig(values))
            }
            saved="Start command saved"
            savedDescription={deployToApply}
            savedAction={deployNowAction(app.id)}
            editable={!readonly}
        >
            <FormField
                control={form.control}
                name="containerCommand"
                render={({ field }) => (
                    <FormItem>
                        <FieldLabel
                            file={COMMAND_FIELDS.containerCommand}
                            hint={'Replaces the image\'s start command. Quote a word with spaces: sh -c "npm start".'}
                        >
                            Command
                        </FieldLabel>
                        <FormControl>
                            <Input
                                {...field}
                                value={field.value ?? ""}
                                placeholder="Image default"
                                className="font-mono"
                            />
                        </FormControl>
                        <FormMessage />
                    </FormItem>
                )}
            />
            <ArgumentFields form={form} readonly={readonly} />
            <Disclosure title="Run as (advanced)" defaultOpen={hasRunAsOverrides(app)}>
                <RunAsFields form={form} privileged={privilegedState(app, privilegedAllowed)} />
            </Disclosure>
            <Disclosure
                title="Stopping (advanced)"
                defaultOpen={app.stopSignal != null || app.stopGracePeriodSeconds != null}
            >
                <StopFields form={form} />
            </Disclosure>
        </SettingsFormCard>
    );
}

function ArgumentFields({ form, readonly }: { form: ContainerConfigForm; readonly: boolean }) {
    const { fields, append, remove } = useFieldArray({ control: form.control, name: "containerArgs" });
    return (
        <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-label-14">
                Arguments
                <FileMark fields={["containerArgs"]} />
            </div>
            {fields.length === 0 && readonly && <p className="text-copy-13 text-muted-foreground">Image default</p>}
            {fields.map((item, index) => (
                <div key={item.id} className="flex items-start gap-2">
                    <FormField
                        control={form.control}
                        name={`containerArgs.${index}.value`}
                        render={({ field }) => (
                            <FormItem className="flex-1">
                                <FormControl>
                                    <Input
                                        {...field}
                                        aria-label={`Argument ${index + 1}`}
                                        placeholder={`Argument ${index + 1}`}
                                        className="font-mono"
                                        disabled={readonly}
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove argument ${index + 1}`}
                        onClick={() => remove(index)}
                        disabled={readonly}
                    >
                        <Trash2 className="size-4" />
                    </Button>
                </div>
            ))}
            {!readonly && (
                <div>
                    <Button type="button" variant="outline" size="sm" onClick={() => append({ value: "" })}>
                        <Plus className="size-4" />
                        Add argument
                    </Button>
                </div>
            )}
        </div>
    );
}

/**
 * Privileged shows only where the platform runs privileged Apps. An App that already is privileged where
 * it may not be keeps the switch, so it can be turned off: until then every deploy fails.
 */
function privilegedState(app: AppExtendedModel, allowed: boolean) {
    if (allowed) return "allowed" as const;
    return app.securityContextPrivileged ? ("refused" as const) : undefined;
}

/** The Linux user and groups the App runs as, and Privileged when the platform offers it. */
function RunAsFields({ form, privileged }: { form: ContainerConfigForm; privileged?: "allowed" | "refused" }) {
    return (
        <>
            <div className="grid items-start gap-4 md:grid-cols-3">
                {runAsFields.map(({ name, label, hint }) => (
                    <FormField
                        control={form.control}
                        key={name}
                        name={name}
                        render={({ field }) => (
                            <FormItem>
                                <FieldLabel hint={hint}>{label}</FieldLabel>
                                <FormControl>
                                    <Input
                                        {...field}
                                        type="number"
                                        placeholder="Image default"
                                        className="font-mono tabular-nums"
                                        value={field.value ?? ""}
                                        onChange={(event) =>
                                            field.onChange(
                                                event.target.value === "" ? null : Number(event.target.value),
                                            )
                                        }
                                    />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                ))}
            </div>
            {privileged && (
                <SwitchField
                    control={form.control}
                    name="securityContextPrivileged"
                    label="Privileged"
                    description={
                        <span className="text-danger">
                            {privileged === "allowed"
                                ? "Removes isolation from the Server and other Apps."
                                : "This platform doesn't run privileged Apps, so deploys fail. Turn it off."}
                        </span>
                    }
                />
            )}
        </>
    );
}

/** Shown for "Image default", which saves no signal of the App's own. */
const IMAGE_SIGNAL = "IMAGE";

/** The signal a stopping Replica gets instead of its image's, and how long it then has before it is killed. */
function StopFields({ form }: { form: ContainerConfigForm }) {
    return (
        <div className="grid items-start gap-4 md:grid-cols-2">
            <FormField
                control={form.control}
                name="stopSignal"
                render={({ field }) => (
                    <FormItem>
                        <FieldLabel hint="Sent to the App's process when a Replica stops, instead of the image's own signal.">
                            Stop signal
                        </FieldLabel>
                        <Select
                            value={field.value ?? IMAGE_SIGNAL}
                            onValueChange={(value) => field.onChange(value === IMAGE_SIGNAL ? null : value)}
                            disabled={field.disabled}
                        >
                            <FormControl>
                                <SelectTrigger>
                                    <SelectValue />
                                </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                                <SelectItem value={IMAGE_SIGNAL}>Image default</SelectItem>
                                {stopSignalZodModel.options.map((signal) => (
                                    <SelectItem key={signal} value={signal}>
                                        {signal}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <FormMessage />
                    </FormItem>
                )}
            />
            <FormField
                control={form.control}
                name="stopGracePeriodSeconds"
                render={({ field }) => (
                    <FormItem>
                        <FieldLabel hint="How long a stopping Replica has after its stop signal before it is killed, up to 300 seconds.">
                            Time to stop
                        </FieldLabel>
                        <div className="relative">
                            <FormControl>
                                <Input
                                    {...field}
                                    type="number"
                                    min={1}
                                    max={300}
                                    placeholder="30"
                                    className="pr-20 font-mono tabular-nums"
                                    value={field.value ?? ""}
                                    onChange={(event) =>
                                        field.onChange(event.target.value === "" ? null : Number(event.target.value))
                                    }
                                />
                            </FormControl>
                            <span
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-copy-13 text-muted-foreground"
                            >
                                seconds
                            </span>
                        </div>
                        <FormMessage />
                    </FormItem>
                )}
            />
        </div>
    );
}

function hasRunAsOverrides(app: AppExtendedModel) {
    return (
        app.securityContextRunAsUser != null ||
        app.securityContextRunAsGroup != null ||
        app.securityContextFsGroup != null ||
        !!app.securityContextPrivileged
    );
}

const runAsFields: {
    name: "securityContextRunAsUser" | "securityContextRunAsGroup" | "securityContextFsGroup";
    label: string;
    hint: string;
}[] = [
    { name: "securityContextRunAsUser", label: "User ID", hint: "The Linux user the App's process runs as." },
    { name: "securityContextRunAsGroup", label: "Group ID", hint: "The Linux group the App's process runs as." },
    {
        name: "securityContextFsGroup",
        label: "Volume group ID",
        hint: "Mounted Volumes become writable by this group.",
    },
];
