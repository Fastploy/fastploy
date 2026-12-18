import { appContracts } from "@/shared/contracts/app";
import type { ServerLossModel } from "@/shared/model/server-loss.model";
import { dataUpToWords } from "@/shared/utils/server-loss.utils";
import { RestoreElsewhereDialog } from "@/web/components/custom/restore-elsewhere-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useDismissed } from "@/web/lib/hooks/use-dismissed";

/**
 * How long an ended restore on another Server stays on the App's Overview: as long as its old copy is offered, unless
 * the person dismisses it sooner.
 */
const SHOWN_FOR_MS = 7 * 24 * 3_600_000;

type Recovery = NonNullable<ServerLossModel["recovery"]>;

/**
 * The App's Server was lost: where its data is, "Restore on another Server" once Fastploy confirmed the
 * loss, and the restore under way or last ended, with the last commit a restored database replayed. Nothing shows
 * while the App's Server is connected and no restore happened lately.
 */
export function ServerLoss({ appId, appName, readonly }: { appId: string; appName: string; readonly: boolean }) {
    const { data: loss } = useApiQuery(appContracts.getServerLoss, { params: { appId } });
    if (!loss) return null;
    const recovery = loss.recovery && shown(loss.recovery) ? loss.recovery : null;
    if (!loss.lostServer && !recovery) return null;
    const open = recovery && ["RESTORING", "DEPLOYING", "DATABASE"].includes(recovery.phase);
    return (
        <section aria-label="Server lost" className="space-y-3">
            {loss.lostServer && !open && <LostServer loss={loss} appId={appId} appName={appName} readonly={readonly} />}
            {recovery && <RecoveryState recovery={recovery} away={!!loss.lostServer} />}
        </section>
    );
}

function shown(recovery: Recovery) {
    return !recovery.finishedAt || Date.now() - new Date(recovery.finishedAt).getTime() < SHOWN_FOR_MS;
}

/** Only a Continuous PostgreSQL database is ever restored elsewhere by itself (invariant 41). */
function lostDetail({ volumes }: ServerLossModel, appName: string, server: string) {
    const back = `It runs again when ${server} is back, or restore it on another Server from its latest Backups now.`;
    if (volumes.some(({ source }) => source === "CONTINUOUS"))
        return `${appName} keeps its data there. Fastploy restores it on another Server by itself only once the other Servers confirm ${server} is gone, and only if its Backups were confirmed to hold every write less than 5 minutes before the loss. ${back}`;
    return `${appName} keeps its data there, which Fastploy never moves by itself, as the Server may still be running it. ${back}`;
}

function LostServer({
    loss,
    appId,
    appName,
    readonly,
}: {
    loss: ServerLossModel;
    appId: string;
    appName: string;
    readonly: boolean;
}) {
    const { formatDateTime } = useDateFormat();
    const server = loss.lostServer;
    if (!server) return null;
    const title = `${server.name} was lost at ${formatDateTime(server.lostAt, true)}`;
    const detail = lostDetail(loss, appName, server.name);
    return (
        <Alert variant="warning">
            <AlertTitle>{title}</AlertTitle>
            <AlertDescription className="space-y-3">
                <p>{detail}</p>
                {loss.refusal && <p className="text-muted-foreground">{loss.refusal}</p>}
                {!readonly && !loss.refusal && (
                    <RestoreElsewhereDialog appId={appId} appName={appName}>
                        <Button variant="outline" size="sm">
                            Restore on another Server
                        </Button>
                    </RestoreElsewhereDialog>
                )}
            </AlertDescription>
        </Alert>
    );
}

/** Once the restore ended, the person may dismiss it; one under way stays. */
function RecoveryState({ recovery, away }: { recovery: Recovery; away: boolean }) {
    const [dismissed, dismiss] = useDismissed(`restore-elsewhere:${recovery.id}`);
    const ended = recovery.phase === "COMPLETED" || recovery.phase === "FAILED";
    if (ended && dismissed) return null;
    return <RecoveryAlert recovery={recovery} away={away} onDismiss={ended ? dismiss : undefined} />;
}

/** `away` while the App's Server is lost. */
function RecoveryAlert({ recovery, away, onDismiss }: { recovery: Recovery; away: boolean; onDismiss?: () => void }) {
    const format = useDateFormat();
    const { formatDateTime } = format;
    const unchanged = recovery.phase === "FAILED" && !recovery.swapped;
    const how = recovery.kind === "AUTOMATIC" ? "Automatic restore on another Server" : "Restore on another Server";
    const where = recovery.targetServerName ? ` on ${recovery.targetServerName}` : "";
    return (
        <Alert variant={recovery.phase === "FAILED" ? "destructive" : "default"} onDismiss={onDismiss}>
            <AlertTitle className="flex items-center gap-2">
                {how}
                {where}
                <StatusBadge object="serverLossRecovery" status={recovery.phase} size="sm" />
            </AlertTitle>
            <AlertDescription className="space-y-1">
                <p>
                    {recovery.lostServerName} was lost at {formatDateTime(recovery.lostAt, true)}.
                    {/* The estimate it started with, until the replayed data says exactly what it holds. */}
                    {recovery.dataUpTo &&
                        !unchanged &&
                        !recovery.lastCommit &&
                        ` The restored data reaches ${formatDateTime(recovery.dataUpTo, true)}.`}
                </p>
                {recovery.lastCommit && <p>{dataUpToWords(format, recovery)}</p>}
                {recovery.error && <p>{recovery.error}</p>}
                {unchanged && (
                    <p>
                        Its data stayed on {recovery.lostServerName}, where it runs again
                        {away && ` once ${recovery.lostServerName} is back`}.
                    </p>
                )}
            </AlertDescription>
        </Alert>
    );
}
