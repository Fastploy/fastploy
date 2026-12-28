import { useState } from "react";
import type { EnvironmentChoice } from "@/shared/contracts/app/backups";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Skeleton } from "@/web/components/ui/skeleton";
import { newDatabaseDefaults, replacesDescription } from "./backup-view.utils";
import { ReplaceConfirmation, RestoreDialogFrame } from "./restore-dialog-frame";
import type { DatabaseRestoreTarget, NewDatabase } from "./use-backup-actions";

/**
 * A database a Backup can restore into: the same database type, in any Project, Environment or Compute. Without a
 * Database schedule that is on, `canSave` is false and the restore would be refused.
 */
export type RestoreDatabase = { id: string; name: string; place: string; engine: string; canSave: boolean };

/** A Backup the dialog offers when it opens on a schedule rather than on one Backup. */
type BackupChoice = { artifactId: string; label: string };

const NEW = "new";

const NEW_DESCRIPTION =
    "Fastploy adds a database of this type, deploys it and restores the Backup into it. No other database changes.";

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
    // A yes covers one Backup into one database; picking another Backup or database asks again.
    const choice = `${into}:${target.artifactId}`;
    const [confirmedFor, setConfirmedFor] = useState<string>();
    const confirmed = confirmedFor === choice;
    const [name, setName] = useState(defaults.name);
    const [environmentId, setEnvironmentId] = useState(defaults.environmentId);
    const replaced = sameType.find(({ id }) => id === into);
    const canRestore = !busy && (replaced ? confirmed : Boolean(name.trim() && environmentId));
    return (
        <RestoreDialogFrame
            open={open}
            title="Restore database"
            description={replaced ? replacesDescription(replaced.name, policy.kind) : NEW_DESCRIPTION}
            canRestore={canRestore}
            replaces={Boolean(replaced)}
            backup={target}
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
                <Select value={into} onValueChange={setInto}>
                    <SelectTrigger id="restore-into">
                        <SelectValue placeholder="Choose a database" />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NEW}>A new database</SelectItem>
                        {sameType.map((database) => (
                            <SelectItem key={database.id} value={database.id} disabled={!database.canSave}>
                                {database.name}
                                <span className="text-muted-foreground">
                                    {" "}
                                    · {database.place}
                                    {!database.canSave && " · needs a Database backup schedule"}
                                </span>
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
                {sameType.some(({ canSave }) => !canSave) && (
                    <p className="text-copy-13 text-muted-foreground">
                        Fastploy saves a database before it replaces its data. To restore into one that needs a Database
                        backup schedule, add one or turn it on under its Backups.
                    </p>
                )}
            </div>
            {replaced ? (
                <ReplaceConfirmation
                    name={replaced.name}
                    confirmed={confirmed}
                    onConfirmedChange={(yes) => setConfirmedFor(yes ? choice : undefined)}
                />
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
