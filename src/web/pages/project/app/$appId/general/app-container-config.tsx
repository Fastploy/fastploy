import { zodResolver } from "@hookform/resolvers/zod";
import type { UseFormReturn } from "react-hook-form";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { appContainerConfigZodModel } from "@/shared/model/app-container-config.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { stopSignalZodModel } from "@/shared/model/stop-signal.model";
import { deployToApply } from "@/shared/settings/field-behaviour";
import { RareSetting, Setting } from "@/web/components/custom/settings-filter";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { Button } from "@/web/components/ui/button";
import { FormControl, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Textarea } from "@/web/components/ui/textarea";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import type { AppSettingsProps } from "../app-settings.types";
import { deployNowAction } from "../deploy-now";
import { useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";
import { useAppSettingSave } from "../use-app-setting-save";
import { newPostgresCommand } from "./postgres-settings.utils";
import { FieldLabel, Subsection, SwitchField } from "./setting-fields";

/** The values the form starts from: what the App has saved. */
function savedContainerConfig(app: AppExtendedModel) {
    return {
        startCommand: app.startCommand ?? "",
        entrypoint: app.entrypoint ?? "",
        securityContextRunAsUser: app.securityContextRunAsUser ?? null,
        securityContextRunAsGroup: app.securityContextRunAsGroup ?? null,
        securityContextFsGroup: app.securityContextFsGroup ?? null,
        securityContextPrivileged: app.securityContextPrivileged ?? false,
        stopSignal: stopSignalZodModel.safeParse(app.stopSignal).data ?? null,
        stopGracePeriodSeconds: app.stopGracePeriodSeconds ?? null,
    };
}

type ContainerConfigForm = UseFormReturn<
    z.input<typeof appContainerConfigZodModel>,
    unknown,
    z.output<typeof appContainerConfigZodModel>
>;

/**
 * The command the App starts with, when it differs from the image's, and the rare entrypoint, "Run as" and stopping
 * settings. One
 * form, so one save never sends another card's stale values.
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
        // The field names the form, as the design's Deploy section lists its commands without card titles.
        <SettingsFormCard
            form={form}
            save={(_state, values) =>
                guarded(changedFields(form.formState.dirtyFields), () => saveContainerConfig(values))
            }
            saved="Start command saved"
            savedDescription={deployToApply}
            savedAction={deployNowAction(app.id)}
            editable={!readonly}
        >
            <Setting terms="Start command, command, CMD, run, arguments">
                <CommandField
                    form={form}
                    name="startCommand"
                    label="Start command"
                    hint={
                        app.appType === "APP"
                            ? "Runs in place of the image's command, through its entrypoint, as Compose's command. Quote a word with spaces, and run a script through a shell: sh -c \"yarn migrate && yarn start\"."
                            : "Runs in place of the image's command, through its entrypoint, which prepares the database's data first. Quote a word with spaces."
                    }
                />
                {app.appType === "POSTGRES" && !readonly && <NewSettingsHint form={form} />}
            </Setting>
            <RareSetting terms="Entrypoint, ENTRYPOINT" set={!!app.entrypoint}>
                <CommandField
                    form={form}
                    name="entrypoint"
                    label="Entrypoint"
                    hint="Runs in place of the image's entrypoint, as Compose's entrypoint, with the command after it. Without a command, it runs alone."
                />
            </RareSetting>
            <RareSetting terms="Run as user, group, volume group, UID, GID, privileged" set={hasRunAsOverrides(app)}>
                <Subsection title="Run as">
                    <RunAsFields form={form} privileged={privilegedState(app, privilegedAllowed)} />
                </Subsection>
            </RareSetting>
            <RareSetting
                terms="Stopping, stop signal, time to stop, grace period, SIGTERM"
                set={app.stopSignal != null || app.stopGracePeriodSeconds != null}
            >
                <Subsection title="Stopping">
                    <StopFields form={form} />
                </Subsection>
            </RareSetting>
        </SettingsFormCard>
    );
}

/** A database keeps the settings it was made with, so this offers it those a new one gets. */
function NewSettingsHint({ form }: { form: ContainerConfigForm }) {
    const offered = newPostgresCommand(form.watch("startCommand") ?? "");
    if (!offered) return null;
    return (
        <p className="flex flex-wrap items-center gap-2 text-copy-13 text-muted-foreground">
            New PostgreSQL databases start with other settings.
            <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => form.setValue("startCommand", offered, { shouldDirty: true, shouldValidate: true })}
            >
                Use them
            </Button>
        </p>
    );
}

/** A command line, on several lines when a shell script needs them. */
function CommandField({
    form,
    name,
    label,
    hint,
}: {
    form: ContainerConfigForm;
    name: "startCommand" | "entrypoint";
    label: string;
    hint: string;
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
                        <Textarea
                            {...field}
                            value={field.value ?? ""}
                            rows={1}
                            spellCheck={false}
                            placeholder="Image default"
                            className="min-h-0 resize-none py-field-y font-mono [field-sizing:content]"
                        />
                    </FormControl>
                    <FormMessage />
                </FormItem>
            )}
        />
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
