import { IconRotate as Restore } from "@tabler/icons-react";
import { useState } from "react";
import { backupsContracts } from "@/shared/contracts/app/backups";
import { Button } from "@/web/components/ui/button";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { restorableBackups, restoreDatabasesOf } from "./backup-view.utils";
import { DatabaseRestoreDialog } from "./database-restore-dialog";
import { RestoreDialogFrame } from "./restore-dialog-frame";
import { useBackupActions } from "./use-backup-actions";

/**
 * Restores one of a database schedule's Backups from its App, the newest unless the person picks another, as the
 * Backups page restores it.
 */
export function ScheduleRestoreButton({ policyId, name }: { policyId: string; name: string }) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <Button aria-label={`Restore a Backup of ${name}`} size="sm" variant="ghost" onClick={() => setOpen(true)}>
                <Restore /> <span className="hidden @lg:inline">Restore</span>
            </Button>
            {open && <ScheduleRestoreDialog policyId={policyId} onClose={() => setOpen(false)} />}
        </>
    );
}

/** The Backups list loads only once the dialog opens: it holds every schedule of the Organization. */
function ScheduleRestoreDialog({ policyId, onClose }: { policyId: string; onClose: () => void }) {
    const list = useApiQuery(backupsContracts.listBackups);
    const actions = useBackupActions();
    const { formatDateTime } = useDateFormat();
    const [picked, setPicked] = useState<string>();
    const policy = list.data?.rows.find(({ id }) => id === policyId);
    const backups = policy ? restorableBackups(policy, (date) => formatDateTime(date)) : [];
    const artifactId = picked ?? backups[0]?.artifactId;
    if (list.isLoadingError || (list.data && !artifactId))
        return (
            <RestoreDialogFrame
                open
                title="Restore database"
                description={
                    list.isLoadingError ? "The Backups couldn't be loaded. Try again." : "No Backup to restore yet."
                }
                canRestore={false}
                onClose={onClose}
                onRestore={() => undefined}
            />
        );
    const closeWhen = (done: boolean) => done && onClose();
    return (
        <DatabaseRestoreDialog
            open
            target={policy && artifactId ? { policy, artifactId } : undefined}
            backups={backups}
            onBackupChange={setPicked}
            databases={restoreDatabasesOf(list.data?.apps ?? [], list.data?.rows ?? [])}
            environments={list.data?.environments ?? []}
            busy={actions.busy}
            onClose={onClose}
            onRestore={Actions.handler(async (target, appId) => closeWhen(await actions.restoreInto(target, appId)))}
            onRestoreNew={Actions.handler(async (target, database) =>
                closeWhen(await actions.restoreIntoNew(target, database)),
            )}
        />
    );
}
