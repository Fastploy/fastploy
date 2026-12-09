import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import {
    type RegistryStorageLocationSettingsModel,
    registryStorageLocationSettingsZodModel,
} from "@/shared/model/registry-storage-location-settings.model";
import { Constants } from "@/shared/utils/constants";
import SelectFormField from "@/web/components/custom/select-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { HelpHint } from "@/web/components/ui/help-hint";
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
    const form = useForm<RegistryStorageLocationSettingsModel>({
        resolver: zodResolver(registryStorageLocationSettingsZodModel),
        defaultValues: { registryStorageLocation: location },
    });
    const save = useApiForm(computeContracts.setRegistryStorage, {
        form,
        input: (values) => ({ params: { computeId }, body: values }),
    });

    return (
        <SettingsFormCard
            title="Image storage"
            description="Where built images are kept. Switching starts empty, so redeploy your Apps afterwards."
            form={form}
            mutation={save}
            saved="Image storage saved"
        >
            <SelectFormField
                form={form}
                name="registryStorageLocation"
                label={
                    <span className="flex items-center gap-2">
                        Keep images in
                        <HelpHint>
                            Fastploy's storage keeps them for you; a Storage Connection keeps them in your own bucket.
                            Fastploy deletes images older than each App's last 5 live deployments every hour.
                        </HelpHint>
                    </span>
                }
                formDescription={<StorageConnectionHint />}
                values={[
                    [Constants.FASTPLOY_REGISTRY_LOCATION, "Fastploy's storage"],
                    ...storageConnections.map(({ id, name }): [string, string] => [id, name]),
                ]}
            />
            {servedBy && <p className="text-copy-13 text-muted-foreground">Served by {servedBy}</p>}
        </SettingsFormCard>
    );
}

function StorageConnectionHint() {
    return (
        <>
            Add a bucket in{" "}
            <Link href="/settings/integrations" className="underline">
                Integrations
            </Link>
            .
        </>
    );
}
