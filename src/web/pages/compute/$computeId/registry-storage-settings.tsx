import { zodResolver } from "@hookform/resolvers/zod";
import { useId } from "react";
import { useForm } from "react-hook-form";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import {
    type RegistryStorageLocationSettingsModel,
    registryStorageLocationSettingsZodModel,
} from "@/shared/model/registry-storage-location-settings.model";
import { Constants } from "@/shared/utils/constants";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { SettingRow, SettingRows } from "@/web/components/custom/setting-rows";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormField } from "@/web/components/ui/form";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { Loaded } from "./security-queries";

/** Where built images are kept, once that is read. */
export default function RegistryStorageSettings({ computeId }: { computeId: string }) {
    const query = useApiQuery(computeContracts.getRegistryStorage, { params: { computeId } });
    return (
        <Loaded query={query}>{(storage) => <RegistryStorageForm computeId={computeId} storage={storage} />}</Loaded>
    );
}

function RegistryStorageForm({
    computeId,
    storage: { location, storageConnections, servedBy },
}: {
    computeId: string;
    /** `servedBy`: the Server whose registry serves the images, once one does. */
    storage: OutputOf<typeof computeContracts.getRegistryStorage>;
}) {
    const id = useId();
    const form = useForm<RegistryStorageLocationSettingsModel>({
        resolver: zodResolver(registryStorageLocationSettingsZodModel),
        defaultValues: { registryStorageLocation: location },
    });
    const save = useApiForm(computeContracts.setRegistryStorage, {
        form,
        input: (values) => ({ params: { computeId }, body: values }),
    });

    return (
        <SettingsFormCard form={form} mutation={save} saved="Image storage saved">
            <SettingRows>
                <SettingRow
                    label={<label htmlFor={id}>Keep images in</label>}
                    hint={
                        <>
                            Fastploy's storage, or your own bucket from{" "}
                            <Link href="/settings/integrations" className="underline">
                                Integrations
                            </Link>
                            . Old images are deleted every hour; each App keeps those of its last 5 live deployments.
                        </>
                    }
                >
                    <FormField
                        control={form.control}
                        name="registryStorageLocation"
                        render={({ field }) => (
                            <ChoiceSelect
                                value={field.value}
                                onValueChange={field.onChange}
                                triggerProps={{ id, className: "cp-pick" }}
                                options={[
                                    { value: Constants.FASTPLOY_REGISTRY_LOCATION, label: "Fastploy's storage" },
                                    ...storageConnections.map(({ id, name }) => ({ value: id, label: name })),
                                ]}
                            />
                        )}
                    />
                </SettingRow>
                {servedBy && (
                    <SettingRow label="Served by" hint="The Server that hands images to the others.">
                        <span className="text-copy-13 text-ink-2">{servedBy}</span>
                    </SettingRow>
                )}
            </SettingRows>
        </SettingsFormCard>
    );
}
