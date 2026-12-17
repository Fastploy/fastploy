import { zodResolver } from "@hookform/resolvers/zod";
import { IconCirclePlusFilled, IconLockFilled, IconTrashFilled } from "@tabler/icons-react";
import { type KeyboardEvent, useId, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { type BuildVariableNamesFormModel, buildVariableNamesFormZodModel } from "@/shared/model/env-edit.model";
import { deployToApply } from "@/shared/settings/field-behaviour";
import { automaticBuildReason, isBuildVariable } from "@/shared/utils/build-variables.utils";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useSavedValuesForm } from "@/web/lib/hooks/use-saved-values-form";
import { deployNowAction } from "../deploy-now";
import { useFileGuardedSave } from "../managed-by-file";
import { useAppSettingSave } from "../use-app-setting-save";
import { buildVariableNameProblem, changedBuildVariableNames } from "./build-variables.utils";
import { useVaultKeys } from "./zeeli-vault-selection";

/**
 * Which variables the App's builds read: the names marked here, from any source, and those the automatic rule
 * picks, shown locked with the framework that reads them. Every other variable reaches the App only when it runs.
 */
export default function BuildVariables({
    app,
    variableNames,
    vaultLinked,
    readonly,
}: {
    app: AppExtendedModel;
    /** The App's own variable names. */
    variableNames: string[];
    /** Whether the Environment reads Zeeli Vault, whose key names are offered too. */
    vaultLinked: boolean;
    readonly: boolean;
}) {
    const guarded = useFileGuardedSave(app.id);
    const saveBuildVariableNames = useAppSettingSave(appContracts.saveAppBuildVariableNames, app.id);
    const vault = useVaultKeys(app.id, vaultLinked);
    const form = useSavedValuesForm<BuildVariableNamesFormModel>(
        { buildVariableNames: app.buildVariableNames },
        { resolver: zodResolver(buildVariableNamesFormZodModel), disabled: readonly },
    );
    const known = [...new Set([...variableNames, ...(vault.keys ?? [])])].sort();
    return (
        <SettingsFormCard<BuildVariableNamesFormModel, BuildVariableNamesFormModel, BuildVariableNamesFormModel>
            title="Used at build"
            description="Builds read only these. Other variables reach the App when it runs."
            form={form}
            save={(_state, values) => guarded(["buildVariableNames"], () => saveBuildVariableNames(values))}
            afterSave={(values, saved) => saved ?? values}
            changeCount={(values) =>
                changedBuildVariableNames(
                    form.formState.defaultValues?.buildVariableNames ?? [],
                    values.buildVariableNames,
                )
            }
            saved="Build variables saved"
            savedDescription={deployToApply}
            savedAction={deployNowAction(app.id)}
            editable={!readonly}
        >
            <LabeledFormField
                control={form.control}
                name="buildVariableNames"
                label={<span className="sr-only">Variables used at build</span>}
                render={({ field }) => (
                    <BuildVariablePicker
                        marked={field.value}
                        known={known}
                        onChange={field.onChange}
                        disabled={field.disabled}
                    />
                )}
            />
        </SettingsFormCard>
    );
}

function BuildVariablePicker({
    marked,
    known,
    onChange,
    disabled,
}: {
    marked: string[];
    known: string[];
    onChange: (names: string[]) => void;
    disabled?: boolean;
}) {
    const automatic = known.filter((name) => automaticBuildReason(name) !== undefined);
    const remove = disabled ? undefined : (name: string) => onChange(marked.filter((other) => other !== name));
    return (
        <div className="space-y-3">
            {automatic.length + marked.length === 0 ? (
                <p className="text-copy-13 text-muted-foreground">The build reads no variables.</p>
            ) : (
                <ListRowGroup>
                    {automatic.map((name) => (
                        <AutomaticRow key={name} name={name} />
                    ))}
                    {marked.map((name) => (
                        <MarkedRow key={name} name={name} onRemove={remove} />
                    ))}
                </ListRowGroup>
            )}
            {!disabled && (
                <AddName
                    marked={marked}
                    suggestions={known.filter((name) => !isBuildVariable(name, marked))}
                    onAdd={(name) => onChange([...marked, name].sort())}
                />
            )}
        </div>
    );
}

function AutomaticRow({ name }: { name: string }) {
    return (
        <ListRow className="justify-between">
            <span className="min-w-0 truncate font-mono text-copy-13">{name}</span>
            <span className="inline-flex shrink-0 items-center gap-1 text-copy-13 text-muted-foreground">
                <IconLockFilled aria-hidden="true" className="size-3.5" />
                Automatic: {automaticBuildReason(name)}
            </span>
        </ListRow>
    );
}

function MarkedRow({ name, onRemove }: { name: string; onRemove?: (name: string) => void }) {
    return (
        <ListRow className="justify-between py-2">
            <span className="min-w-0 truncate font-mono text-copy-13">{name}</span>
            {onRemove && (
                <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Stop reading ${name} at build`}
                    onClick={() => onRemove(name)}
                >
                    <IconTrashFilled className="size-4" />
                </Button>
            )}
        </ListRow>
    );
}

/** A name from the App's variables, Zeeli Vault or anywhere else, such as a key a reference reads. */
function AddName({
    marked,
    suggestions,
    onAdd,
}: {
    marked: string[];
    suggestions: string[];
    onAdd: (name: string) => void;
}) {
    const listId = useId();
    const [name, setName] = useState("");
    const [problem, setProblem] = useState<string>();
    const add = () => {
        const trimmed = name.trim();
        const found = buildVariableNameProblem(trimmed, marked);
        setProblem(found);
        if (found) return;
        onAdd(trimmed);
        setName("");
    };
    // Enter adds the name instead of saving the whole tab.
    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        add();
    };
    return (
        <div className="space-y-2">
            <div className="flex gap-2">
                <Input
                    aria-label="Variable the build reads"
                    placeholder="NAME"
                    className="flex-1 font-mono"
                    list={listId}
                    value={name}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setName(event.target.value)}
                    onKeyDown={onKeyDown}
                />
                <Button type="button" variant="outline" onClick={add}>
                    <IconCirclePlusFilled className="size-4" />
                    Add
                </Button>
            </div>
            <datalist id={listId}>
                {suggestions.map((suggestion) => (
                    <option key={suggestion} value={suggestion} />
                ))}
            </datalist>
            {problem && <p className="text-copy-13 text-danger">{problem}</p>}
        </div>
    );
}
