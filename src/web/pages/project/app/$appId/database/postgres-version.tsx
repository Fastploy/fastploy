import { IconDatabaseFilled } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { PostgresUpgradeStatus } from "@/shared/model/postgres-database.model";
import { isPostgresMajor, nextPostgresMajor } from "@/shared/postgres/postgres-catalog";
import { ReadonlyInfo } from "@/web/components/custom/readonly-info";
import RetryNotice from "@/web/components/custom/retry-notice";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/web/components/ui/card";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";

type Status = NonNullable<PostgresUpgradeStatus>;
type Latest = NonNullable<Status["latest"]>;

/** How often the card reads an upgrade that runs, besides the App's live changes. */
const RUNNING_REFRESH_MS = 5_000;

const PHASE_WORDS: Record<Latest["phase"], string> = {
    STOPPING: "stopping the database",
    SAVING: "saving the database for Undo",
    CLONING: "copying the database",
    UPGRADING: "upgrading the data",
    SWAPPED: "starting the database",
};

/**
 * A Fastploy PostgreSQL database's version: once it has run, "Upgrade to PostgreSQL 19" upgrades it in place, saving
 * it first, and "Undo upgrade" brings that copy back for 7 days. While one runs, its step; after one failed, why.
 */
export default function PostgresVersion({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const params = { appId: app.id };
    const status = useApiQuery(
        appContracts.getPostgresUpgrade,
        { params },
        {
            refetchInterval: ({ state }) => (state.data?.latest?.status === "RUNNING" ? RUNNING_REFRESH_MS : false),
        },
    );
    if (status.error)
        return (
            <VersionCard>
                <RetryNotice
                    message={presentFailure(status.error).summary}
                    onRetry={async () => {
                        await status.refetch();
                    }}
                />
            </VersionCard>
        );
    if (status.data === undefined)
        return (
            <VersionCard>
                <SkeletonRows label="Loading the PostgreSQL version" />
            </VersionCard>
        );
    if (status.data === null) return null;
    return (
        <VersionCard>
            <VersionRow app={app} status={status.data} readonly={readonly} />
        </VersionCard>
    );
}

function VersionCard({ children }: { children: ReactNode }) {
    return (
        <Card>
            <CardHeader>
                <CardTitle>PostgreSQL</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">{children}</CardContent>
        </Card>
    );
}

function VersionRow({ app, status, readonly }: { app: AppExtendedModel; status: Status; readonly: boolean }) {
    const { formatDateTime } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const upgrade = useApiMutation(appContracts.upgradePostgres, { problems: "caller" });
    const undo = useApiMutation(appContracts.undoPostgresUpgrade, { problems: "caller" });
    const params = { appId: app.id };
    const running = status.latest?.status === "RUNNING" ? status.latest : undefined;
    const busy = Boolean(running) || upgrade.isPending || undo.isPending;
    const failed = status.latest?.status === "FAILED" ? status.latest : undefined;

    const confirmUpgrade = async (next: NonNullable<Status["next"]>) => {
        const confirmed = await openDialog({
            title: `Upgrade ${app.name} to PostgreSQL ${next.major}?`,
            description: `The database stops for a few minutes while PostgreSQL ${next.major} upgrades its data in place, with its extensions. Fastploy saves it first: Undo upgrade brings it back on PostgreSQL ${status.major} for 7 days. If the upgrade fails, the database runs PostgreSQL ${status.major} again, as it was.`,
            okButton: `Upgrade to PostgreSQL ${next.major}`,
        });
        if (confirmed)
            await Toast.fromMutation(
                () => upgrade.mutateAsync({ params, body: { major: next.major } }),
                "Upgrade started",
                "Starting…",
            );
    };
    const confirmUndo = async (until: Date) => {
        const confirmed = await openDialog({
            title: `Undo the upgrade of ${app.name}?`,
            description: `The database goes back to PostgreSQL ${status.latest?.fromMajor ?? ""} with its data as it was right before the upgrade, which Fastploy keeps until ${formatDateTime(until)}. Everything written since the upgrade is lost.`,
            okButton: "Undo upgrade",
            destructive: true,
        });
        if (confirmed) await Toast.fromMutation(() => undo.mutateAsync({ params }), "Undo started", "Starting…");
    };

    const actions = !readonly && !running && (
        <>
            {status.undo && (
                <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => status.undo && void confirmUndo(status.undo.until)}
                >
                    Undo upgrade
                </Button>
            )}
            {status.next && (
                <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() => status.next && void confirmUpgrade(status.next)}
                >
                    Upgrade to PostgreSQL {status.next.major}
                </Button>
            )}
        </>
    );
    return (
        <>
            <ReadonlyInfo
                icon={IconDatabaseFilled}
                value={`PostgreSQL ${status.version}`}
                detail={detail(status, running, formatDateTime)}
                action={actions}
            />
            {failed?.error && (
                <p role="alert" className="text-copy-13 text-destructive">
                    {failed.error}
                </p>
            )}
        </>
    );
}

/** The line under the version: the running step, until when Undo is possible, the next version, or that it is the newest. */
function detail(status: Status, running: Latest | undefined, formatDateTime: (date: Date) => string) {
    if (running) {
        const what = running.kind === "UNDO" ? "Undoing the upgrade" : `Upgrading to PostgreSQL ${running.toMajor}`;
        // While a step waits, its first line says why; the Agent's own words follow on the next.
        const waiting = running.error?.split("\n")[0];
        return waiting ? `${what}: ${waiting}` : `${what}: ${PHASE_WORDS[running.phase]}…`;
    }
    if (status.undo) return `Undo upgrade is possible until ${formatDateTime(status.undo.until)}.`;
    if (status.next) return `PostgreSQL ${status.next.version} is available.`;
    // A database that never ran is offered no upgrade, but a newer version may exist.
    return isPostgresMajor(status.major) && !nextPostgresMajor(status.major)
        ? "The newest PostgreSQL version Fastploy runs."
        : undefined;
}
