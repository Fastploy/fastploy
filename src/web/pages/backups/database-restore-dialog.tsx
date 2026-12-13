import { useState } from "react";
import type { EnvironmentChoice } from "@/shared/contracts/app/backups";
import { Checkbox } from "@/web/components/ui/checkbox";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Skeleton } from "@/web/components/ui/skeleton";
import { newDatabaseDefaults } from "./backup-view.utils";
import { RestoreDialogFrame } from "./restore-dialog-frame";
import type { DatabaseRestoreTarget, NewDatabase } from "./use-backup-actions";

/** A database a Backup can restore into: the same database type, in any Project, Environment or Compute. */
export type RestoreDatabase = { id: string; name: string; place: string; engine: string };

/** A Backup the dialog offers when it opens on a schedule rather than on one Backup. */
type BackupChoice = { artifactId: string; label: string };

const NEW = "new";

const NEW_DESCRIPTION =
    "Fastploy adds a database of this type, deploys it and restores the Backup into it. No other database changes.";

const replacesDescription = (name: string) =>
    `This deletes the data in ${name} and replaces it with the Backup. Fastploy saves a copy first, so Undo restore brings it back.`;

/**
 * A logical Backup restores into a new database, which leaves every other one as it is, or replaces the data of its
 * own database or any other of the same type. A new database is the default, as the one choice that changes nothing.
 */
export function DatabaseRestoreDialog({
    open,
    target,
    backups,
    onBackupChange,
    ...choices
}: {
    open: boolean;
    /** Unset while the dialog loads what it offers. */
    target?: DatabaseRestoreTarget;
    backups?: BackupChoice[];
    onBackupChange?: (artifactId: string) => void;
    databases: RestoreDatabase[];
    environments: EnvironmentChoice[];
    busy: boolean;
    onClose: () => void;
    onRestore: (target: DatabaseRestoreTarget, appId: string) => void;
    onRestoreNew: (target: DatabaseRestoreTarget, database: NewDatabase) => void;
}) {
    if (!target)
        return (
            <RestoreDialogFrame
                open={open}
                title="Restore database"
                description={NEW_DESCRIPTION}
                canRestore={false}
                onClose={choices.onClose}
                onRestore={() => undefined}
            >
                <Skeleton className="h-24 w-full" />
            </RestoreDialogFrame>
        );
    return (
        <RestoreChoices key={target.policy.id} open={open} target={target} {...choices}>
            {backups && onBackupChange && (
                <BackupSelect backups={backups} value={target.artifactId} onChange={onBackupChange} />
            )}
        </RestoreChoices>
    );
}

function RestoreChoices({
    open,
    target,
    databases,
    environments,
    busy,
    onClose,
    onRestore,
    onRestoreNew,
    children,
}: Omit<Parameters<typeof DatabaseRestoreDialog>[0], "backups" | "onBackupChange" | "target"> & {
    target: DatabaseRestoreTarget;
    children: React.ReactNode;
}) {
    const { policy } = target;
    const sameType = databases.filter(({ engine }) => engine === policy.databaseEngine);
    const defaults = newDatabaseDefaults(policy, environments);
    const [into, setInto] = useState(NEW);
    const [confirmed, setConfirmed] = useState(false);
    const [name, setName] = useState(defaults.name);
    const [environmentId, setEnvironmentId] = useState(defaults.environmentId);
    const replaced = sameType.find(({ id }) => id === into);
    const canRestore = !busy && (replaced ? confirmed : Boolean(name.trim() && environmentId));
    return (
        <RestoreDialogFrame
            open={open}
            title="Restore database"
            description={replaced ? replacesDescription(replaced.name) : NEW_DESCRIPTION}
            canRestore={canRestore}
            replaces={Boolean(replaced)}
            onClose={onClose}
            onRestore={() =>
                replaced
                    ? onRestore(target, replaced.id)
                    : onRestoreNew(target, { environmentId: environmentId ?? "", name })
            }
        >
            {children}
            <div className="space-y-2">
                <Label htmlFor="restore-into">Restore into</Label>
                <Select
                    value={into}
                    onValueChange={(next) => {
                        setInto(next);
                        setConfirmed(false);
                    }}
                >
                    <SelectTrigger id="restore-into">
                        <SelectValue placeholder="Choose a database" />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NEW}>A new database</SelectItem>
                        {sameType.map((database) => (
                            <SelectItem key={database.id} value={database.id}>
                                {database.name}
                                <span className="text-muted-foreground"> · {database.place}</span>
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>
            {replaced ? (
                <ReplaceConfirmation name={replaced.name} confirmed={confirmed} onConfirmedChange={setConfirmed} />
            ) : (
                <NewDatabaseFields
                    name={name}
                    onNameChange={setName}
                    environmentId={environmentId}
                    onEnvironmentChange={setEnvironmentId}
                    environments={defaults.environments}
                />
            )}
        </RestoreDialogFrame>
    );
}

/** Replacing a database's data is never the default, and takes a second, explicit yes. */
function ReplaceConfirmation({
    name,
    confirmed,
    onConfirmedChange,
}: {
    name: string;
    confirmed: boolean;
    onConfirmedChange: (confirmed: boolean) => void;
}) {
    return (
        <div className="flex items-start gap-3 rounded-lg border border-destructive/50 p-4">
            <Checkbox
                id="restore-replace-confirm"
                checked={confirmed}
                onCheckedChange={(state) => onConfirmedChange(state === true)}
            />
            <Label htmlFor="restore-replace-confirm" className="text-danger">
                Replace all data in {name} with this Backup
            </Label>
        </div>
    );
}

function NewDatabaseFields({
    name,
    onNameChange,
    environmentId,
    onEnvironmentChange,
    environments,
}: {
    name: string;
    onNameChange: (name: string) => void;
    environmentId?: string;
    onEnvironmentChange: (environmentId: string) => void;
    environments: EnvironmentChoice[];
}) {
    return (
        <>
            <div className="space-y-2">
                <Label htmlFor="restore-new-name">Name</Label>
                <Input
                    id="restore-new-name"
                    value={name}
                    maxLength={63}
                    onChange={(event) => onNameChange(event.target.value)}
                />
            </div>
            <div className="space-y-2">
                <Label htmlFor="restore-new-environment">Environment</Label>
                {environments.length === 0 ? (
                    <p className="text-copy-13 text-muted-foreground">
                        You can't add Apps to any Environment of this Project.
                    </p>
                ) : (
                    <Select value={environmentId} onValueChange={onEnvironmentChange}>
                        <SelectTrigger id="restore-new-environment">
                            <SelectValue placeholder="Choose an Environment" />
                        </SelectTrigger>
                        <SelectContent>
                            {environments.map((environment) => (
                                <SelectItem key={environment.id} value={environment.id}>
                                    {environment.name}
                                    <span className="text-muted-foreground"> · {environment.projectName}</span>
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                )}
            </div>
        </>
    );
}

function BackupSelect({
    backups,
    value,
    onChange,
}: {
    backups: BackupChoice[];
    value: string;
    onChange: (artifactId: string) => void;
}) {
    return (
        <div className="space-y-2">
            <Label htmlFor="restore-backup">Backup</Label>
            <Select value={value} onValueChange={onChange}>
                <SelectTrigger id="restore-backup">
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    {backups.map((backup) => (
                        <SelectItem key={backup.artifactId} value={backup.artifactId}>
                            {backup.label}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
        </div>
    );
}
