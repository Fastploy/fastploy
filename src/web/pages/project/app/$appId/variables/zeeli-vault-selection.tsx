import { zodResolver } from "@hookform/resolvers/zod";
import { type UseFormReturn, useWatch } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import {
    selectedZeeliVaultKeys,
    type ZeeliVaultLinkViewModel,
    type ZeeliVaultSelectionFormModel,
    zeeliVaultSelectionFormZodModel,
} from "@/shared/model/zeeli-vault.model";
import { deployToApply } from "@/shared/settings/field-behaviour";
import { environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import SelectFormField from "@/web/components/custom/select-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { Card, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Checkbox } from "@/web/components/ui/checkbox";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Link } from "@/web/components/ui/link";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import { deployNowAction } from "../deploy-now";
import { FileMark, useFileGuardedSave } from "../managed-by-file";
import { changedFields } from "../managed-by-file.utils";
import { useAppSettingSave } from "../use-app-setting-save";

const SELECTIONS: [string, string][] = [
    ["ALL", "All keys"],
    ["SELECTED", "Selected keys"],
    ["NONE", "None"],
];

type VaultKeys = { keys?: string[]; error?: string };

/**
 * Which keys of the Environment's Zeeli Vault environment the App receives. Only key names reach the
 * page; values stay in Vault until a Deployment reads them.
 */
export default function ZeeliVaultSelection({
    app,
    link,
    variableNames,
    readonly,
}: {
    app: AppExtendedModel;
    link: ZeeliVaultLinkViewModel | null;
    variableNames: string[];
    readonly: boolean;
}) {
    if (!link) return <NotConnected app={app} />;
    return <SelectionForm app={app} link={link} variableNames={variableNames} readonly={readonly} />;
}

function NotConnected({ app }: { app: AppExtendedModel }) {
    return (
        <Card>
            <CardHeader>
                <CardTitle>Zeeli Vault</CardTitle>
                <CardDescription>
                    Not linked.{" "}
                    <Link className="text-foreground underline-offset-4 hover:underline" href={environmentPath(app)}>
                        Link Zeeli Vault in Environment settings
                    </Link>
                    .
                </CardDescription>
            </CardHeader>
        </Card>
    );
}

/** One red line when the link no longer works. */
function BrokenLink({ link }: { link: ZeeliVaultLinkViewModel }) {
    if (link.disconnectedAt)
        return (
            <p className="text-copy-13 text-danger">
                Zeeli Vault removed this link, so Deployments fail. Link it again in Environment settings.
            </p>
        );
    if (link.lastError) return <p className="text-copy-13 text-danger">{link.lastError}</p>;
    return null;
}

function SelectionForm({
    app,
    link,
    variableNames,
    readonly,
}: {
    app: AppExtendedModel;
    link: ZeeliVaultLinkViewModel;
    variableNames: string[];
    readonly: boolean;
}) {
    const guarded = useFileGuardedSave(app.id);
    const saveZeeliVaultSelection = useAppSettingSave(appContracts.saveAppZeeliVaultSelection, app.id);
    const vault = useVaultKeys(app.id);
    const form = useSavedValuesForm<ZeeliVaultSelectionFormModel>(
        {
            vaultSelection: app.vaultSelection as ZeeliVaultSelectionFormModel["vaultSelection"],
            vaultKeys: app.vaultKeys,
        },
        { resolver: zodResolver(zeeliVaultSelectionFormZodModel), disabled: readonly },
    );
    const [vaultSelection, vaultKeys] = useWatch({ control: form.control, name: ["vaultSelection", "vaultKeys"] });
    return (
        <SettingsFormCard<ZeeliVaultSelectionFormModel, ZeeliVaultSelectionFormModel, ZeeliVaultSelectionFormModel>
            title="Zeeli Vault"
            description={
                <span className="inline-flex items-center gap-2">
                    {link.vaultProjectName} / {link.vaultEnvironmentName}
                    <HelpHint>An App variable with the same name wins.</HelpHint>
                </span>
            }
            form={form}
            save={(_state, values) =>
                guarded(changedFields(form.formState.dirtyFields), () => saveZeeliVaultSelection(values))
            }
            afterSave={(values, saved) => saved ?? values}
            saved="Zeeli Vault keys saved"
            savedDescription={deployToApply}
            savedAction={deployNowAction(app.id)}
            editable={!readonly}
        >
            <BrokenLink link={link} />
            <SelectFormField
                form={form}
                name="vaultSelection"
                label={
                    <span className="flex items-center gap-2">
                        Keys this App receives
                        <FileMark fields={["vaultSelection", "vaultKeys"]} />
                    </span>
                }
                values={SELECTIONS}
            />
            {vaultSelection === "SELECTED" && <KeyPicker form={form} available={vault.keys ?? []} />}
            <ReceivedKeys vault={vault} selection={{ vaultSelection, vaultKeys }} variableNames={variableNames} />
        </SettingsFormCard>
    );
}

/** Vault's key names, read once when the section opens; nothing while the Environment is not linked. */
export function useVaultKeys(appId: string, linked = true): VaultKeys {
    const { data, error } = useApiQuery(appContracts.listAppZeeliVaultKeys, { params: { appId } }, { enabled: linked });
    if (!linked) return {};
    if (error) return { error: presentFailure(error).summary };
    return data ? { keys: data } : {};
}

function KeyPicker({ form, available }: { form: UseFormReturn<ZeeliVaultSelectionFormModel>; available: string[] }) {
    return (
        <LabeledFormField
            control={form.control}
            name="vaultKeys"
            label="Selected keys"
            render={({ field }) => {
                const names = [...new Set([...available, ...field.value])].sort();
                const toggle = (name: string, checked: boolean) =>
                    field.onChange(checked ? [...field.value, name] : field.value.filter((key) => key !== name));
                return (
                    <ul className="grid gap-2 md:grid-cols-2">
                        {names.map((name) => (
                            <li key={name} className="flex items-center gap-2">
                                <Checkbox
                                    id={`zeeli-vault-key-${name}`}
                                    checked={field.value.includes(name)}
                                    disabled={field.disabled}
                                    onCheckedChange={(checked) => toggle(name, checked === true)}
                                />
                                <label htmlFor={`zeeli-vault-key-${name}`} className="font-mono text-copy-13">
                                    {name}
                                </label>
                            </li>
                        ))}
                    </ul>
                );
            }}
        />
    );
}

/** The keys a Deployment will receive, which App variables replace, and selected keys Vault lacks. */
function ReceivedKeys({
    vault,
    selection,
    variableNames,
}: {
    vault: VaultKeys;
    selection: Pick<ZeeliVaultSelectionFormModel, "vaultSelection" | "vaultKeys">;
    variableNames: string[];
}) {
    if (vault.error) return <p className="text-copy-13 text-danger">{vault.error}</p>;
    if (!vault.keys) return <p className="text-copy-13 text-muted-foreground">Reading key names from Zeeli Vault…</p>;
    const received = selectedZeeliVaultKeys(vault.keys, selection);
    const inVault = new Set(vault.keys);
    const appVariables = new Set(variableNames);
    const missing =
        selection.vaultSelection === "SELECTED" ? selection.vaultKeys.filter((name) => !inVault.has(name)) : [];
    if (received.length === 0 && missing.length === 0)
        return <p className="text-copy-13 text-muted-foreground">This App receives no Zeeli Vault variables.</p>;
    return (
        <section aria-label="Zeeli Vault variables this App receives" className="space-y-2">
            <p className="text-label-13">Receives</p>
            <ul className="space-y-1">
                {received.map((name) => (
                    <li key={name} className="flex items-center gap-2 font-mono text-copy-13">
                        {name}
                        {appVariables.has(name) && <StatusBadge size="sm">App variable wins</StatusBadge>}
                    </li>
                ))}
                {missing.map((name) => (
                    <li key={name} className="flex items-center gap-2 font-mono text-copy-13">
                        {name}
                        <StatusBadge tone="destructive" size="sm">
                            Not in Vault
                        </StatusBadge>
                    </li>
                ))}
            </ul>
        </section>
    );
}
