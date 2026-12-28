import { zodResolver } from "@hookform/resolvers/zod";
import { useId } from "react";
import { type UseFormReturn, useForm } from "react-hook-form";
import type { z } from "zod";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import { formatMegabytes } from "@/shared/format/number";
import { BUILD_RESOURCE_DEFAULTS, buildSettingsZodModel } from "@/shared/model/build-settings.model";
import type { ServerInfoModel } from "@/shared/model/server-info.model";
import { Constants } from "@/shared/utils/constants";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { CoresInput, MegabytesInput } from "@/web/components/custom/resource-inputs";
import { decimal } from "@/web/components/custom/resource-inputs.utils";
import { SettingRow, SettingRows } from "@/web/components/custom/setting-rows";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormField } from "@/web/components/ui/form";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { Loaded } from "./security-queries";

type BuildSettingsForm = UseFormReturn<
    z.input<typeof buildSettingsZodModel>,
    unknown,
    z.output<typeof buildSettingsZodModel>
>;

type BuildServer = Pick<ServerInfoModel, "name" | "schedulable">;

export default function BuildCapacitySettings({ computeId, servers }: { computeId: string; servers: BuildServer[] }) {
    const query = useApiQuery(computeContracts.getBuildSettings, { params: { computeId } });
    return (
        <Loaded query={query}>
            {(buildSettings) => (
                <BuildCapacityForm computeId={computeId} buildSettings={buildSettings} servers={servers} />
            )}
        </Loaded>
    );
}

function BuildCapacityForm({
    computeId,
    buildSettings,
    servers,
}: {
    computeId: string;
    buildSettings: OutputOf<typeof computeContracts.getBuildSettings>;
    servers: BuildServer[];
}) {
    const form = useForm<z.input<typeof buildSettingsZodModel>, unknown, z.output<typeof buildSettingsZodModel>>({
        resolver: zodResolver(buildSettingsZodModel),
        defaultValues: {
            ...buildSettings,
            buildServer: pinnedBuildServer(buildSettings.buildServer) ?? Constants.BUILD_AUTO_SERVER_VALUE,
        },
    });
    const save = useApiForm(computeContracts.saveBuildSettings, {
        form,
        input: (values) => ({
            params: { computeId },
            body: { ...values, buildServer: selectedBuildServer(values.buildServer) },
        }),
    });

    return (
        <SettingsFormCard form={form} mutation={save} saved="Build settings saved">
            <SettingRows>
                <BuildServerRow form={form} servers={servers} />
                <SettingRow label="Memory" hint="The memory each build is sure to get, and the most it may use.">
                    <ResourceField
                        form={form}
                        name="memoryReservation"
                        label="Guaranteed memory"
                        Field={MegabytesInput}
                    />
                    <ResourceField form={form} name="memoryLimit" label="Max memory" Field={MegabytesInput} />
                </SettingRow>
                <SettingRow label="CPU" hint="The cores each build is sure to get, and the most it may use.">
                    <ResourceField form={form} name="cpuReservation" label="Guaranteed CPU" Field={CoresInput} />
                    <ResourceField form={form} name="cpuLimit" label="Max CPU" Field={CoresInput} />
                </SettingRow>
            </SettingRows>
        </SettingsFormCard>
    );
}

/** One end of a build's range. Its short caption stands beside it; its whole name is for a screen reader. */
function ResourceField({
    form,
    name,
    label,
    Field,
}: {
    form: BuildSettingsForm;
    name: BuildResource;
    label: string;
    Field: typeof MegabytesInput | typeof CoresInput;
}) {
    return (
        <LabeledFormField
            control={form.control}
            name={name}
            label={label}
            labelProps={{ className: "sr-only" }}
            itemClassName="cp-range"
            render={({ field }) => (
                <>
                    <span aria-hidden="true">{name.endsWith("Limit") ? "Up to" : "At least"}</span>
                    <FormControl>
                        <Field value={field.value} onChange={field.onChange} placeholder={placeholder(name)} />
                    </FormControl>
                </>
            )}
        />
    );
}

/** Automatic is stored as no pinned build Server. */
function selectedBuildServer(value: string | null | undefined) {
    return value === Constants.BUILD_AUTO_SERVER_VALUE || !value ? null : value;
}

/** The Server builds are pinned to, if any; a stored "automatic" means Automatic too. */
function pinnedBuildServer(value: string | null | undefined) {
    return value && value !== Constants.BUILD_SERVER_AUTOMATIC_VALUE ? value : undefined;
}

function BuildServerRow({ form, servers }: { form: BuildSettingsForm; servers: BuildServer[] }) {
    const id = useId();
    return (
        <SettingRow
            label={<label htmlFor={id}>Run builds on</label>}
            hint="Automatic picks Build Servers first, then the Server with the most free memory."
        >
            <FormField
                control={form.control}
                name="buildServer"
                render={({ field }) => (
                    <ChoiceSelect
                        value={field.value || Constants.BUILD_AUTO_SERVER_VALUE}
                        onValueChange={field.onChange}
                        triggerProps={{ id, className: "cp-pick" }}
                        options={[
                            { value: Constants.BUILD_AUTO_SERVER_VALUE, label: "Automatic" },
                            ...servers.map(({ name, schedulable }) => ({
                                value: name,
                                label: schedulable ? name : `${name} (unavailable)`,
                                disabled: !schedulable,
                            })),
                        ]}
                    />
                )}
            />
        </SettingRow>
    );
}

type BuildResource = keyof typeof BUILD_RESOURCE_DEFAULTS;

/** A blank field saves the default, so it shows the default. */
function placeholder(name: BuildResource) {
    const value = BUILD_RESOURCE_DEFAULTS[name];
    return name.startsWith("memory") ? formatMegabytes(value) : decimal(value / 1_000);
}
