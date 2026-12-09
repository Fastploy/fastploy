import { zodResolver } from "@hookform/resolvers/zod";
import { appContracts } from "@/shared/contracts/app";
import {
    type ConnectionPoolingModel,
    connectionPoolingZodModel,
    MAX_CONNECTION_POOL_SIZE,
} from "@/shared/model/postgres-database.model";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { FormControl, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import type { AppSettingsProps } from "../app-settings.types";
import { FieldLabel, SwitchField } from "../general/setting-fields";
import { useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";

const POOLER = {
    connectionPooling: ["connectionPooling", "connectionPoolSize"],
    connectionPoolSize: ["connectionPooling", "connectionPoolSize"],
};

/** PgBouncer in front of this database, for workloads that open many short connections. */
export default function ConnectionPooling({ app, readonly }: AppSettingsProps) {
    const guarded = useFileGuardedSave(app.id);
    const form = useSavedValuesForm<ConnectionPoolingModel>(
        { connectionPooling: app.connectionPooling, connectionPoolSize: app.connectionPoolSize },
        { resolver: zodResolver(connectionPoolingZodModel), disabled: readonly },
    );
    const enabled = form.watch("connectionPooling");
    const pooling = useApiMutation(appContracts.saveConnectionPooling, { problems: "caller" });
    const save = saveThrough({
        mutateAsync: (body: ConnectionPoolingModel) => pooling.mutateAsync({ params: { appId: app.id }, body }),
    });

    return (
        <SettingsFormCard
            title="Connection pooling"
            form={form}
            save={(state, values) =>
                // fastploy.yaml's pooler key manages both settings.
                guarded(changedFields(form.formState.dirtyFields, POOLER), () => save(state, values))
            }
            saved="Connection pooling saved"
            editable={!readonly}
        >
            <SwitchField
                control={form.control}
                name="connectionPooling"
                label="Connection pooling"
                hint="Adds pooled URLs on Connect."
                file={["connectionPooling"]}
            />
            {enabled && (
                <FormField
                    control={form.control}
                    name="connectionPoolSize"
                    render={({ field }) => (
                        <FormItem>
                            <FieldLabel
                                file={POOLER.connectionPoolSize}
                                hint="Connections each pooler keeps open. About 20 per CPU core works well."
                            >
                                Pool size
                            </FieldLabel>
                            <FormControl>
                                <Input
                                    {...field}
                                    type="number"
                                    min={1}
                                    max={MAX_CONNECTION_POOL_SIZE}
                                    placeholder="20"
                                    className="font-mono tabular-nums"
                                    value={field.value ?? ""}
                                    onChange={(event) =>
                                        field.onChange(
                                            event.target.value === "" ? undefined : Number(event.target.value),
                                        )
                                    }
                                />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />
            )}
        </SettingsFormCard>
    );
}
