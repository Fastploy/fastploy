import { zodResolver } from "@hookform/resolvers/zod";
import { type UseFormReturn, useForm } from "react-hook-form";
import type { z } from "zod";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import { BUILD_RESOURCE_DEFAULTS, buildSettingsZodModel } from "@/shared/model/build-settings.model";
import type { ServerInfoModel } from "@/shared/model/server-info.model";
import { Constants } from "@/shared/utils/constants";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { LearnMore } from "@/web/components/custom/learn-more";
import { CoresInput, MegabytesInput } from "@/web/components/custom/resource-inputs";
import { formatCores, formatMegabytes } from "@/web/components/custom/resource-inputs.utils";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl } from "@/web/components/ui/form";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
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
        <SettingsFormCard
            title="Build capacity"
            description={
                <>
                    How much CPU and memory each build gets. Leave blank for defaults. <LearnMore href="/docs/builds" />
                </>
            }
            form={form}
            mutation={save}
            saved="Build settings saved"
            contentClassName="space-y-6"
        >
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <BuildServerField form={form} servers={servers} />
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {buildResourceFields.map(({ name, label, Field }) => (
                    <LabeledFormField
                        key={name}
                        control={form.control}
                        name={name}
                        label={label}
                        render={({ field }) => (
                            <FormControl>
                                <Field value={field.value} onChange={field.onChange} placeholder={placeholder(name)} />
                            </FormControl>
                        )}
                    />
                ))}
            </div>
        </SettingsFormCard>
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

function BuildServerField({ form, servers }: { form: BuildSettingsForm; servers: BuildServer[] }) {
    return (
        <LabeledFormField
            control={form.control}
            name="buildServer"
            label={
                <span className="flex items-center gap-2">
                    Run builds on
                    <HelpHint>Automatic picks Build Servers first, then the Server with the most free memory.</HelpHint>
                </span>
            }
            render={({ field }) => (
                <Select onValueChange={field.onChange} value={field.value || Constants.BUILD_AUTO_SERVER_VALUE}>
                    <FormControl>
                        <SelectTrigger>
                            <SelectValue placeholder="Automatic" />
                        </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                        <SelectItem value={Constants.BUILD_AUTO_SERVER_VALUE}>Automatic</SelectItem>
                        {servers.map((server) => (
                            <SelectItem key={server.name} value={server.name} disabled={!server.schedulable}>
                                {server.name}
                                {!server.schedulable ? " (unavailable)" : ""}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            )}
        />
    );
}

type BuildResource = keyof typeof BUILD_RESOURCE_DEFAULTS;

/** A blank field saves the default, so it shows the default. */
function placeholder(name: BuildResource) {
    const value = BUILD_RESOURCE_DEFAULTS[name];
    return name.startsWith("memory") ? formatMegabytes(value) : formatCores(value);
}

const buildResourceFields: { name: BuildResource; label: string; Field: typeof MegabytesInput | typeof CoresInput }[] =
    [
        { name: "memoryReservation", label: "Guaranteed memory", Field: MegabytesInput },
        { name: "memoryLimit", label: "Max memory", Field: MegabytesInput },
        { name: "cpuReservation", label: "Guaranteed CPU (cores)", Field: CoresInput },
        { name: "cpuLimit", label: "Max CPU (cores)", Field: CoresInput },
    ];
