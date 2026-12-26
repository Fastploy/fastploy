import { IconDatabaseFilled } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import type { DatabaseUpgradeStatus } from "@/shared/model/database-upgrade.model";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ReadonlyInfo } from "@/web/components/custom/readonly-info";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/web/components/ui/card";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";

type Status = NonNullable<DatabaseUpgradeStatus>;
type Latest = NonNullable<Status["latest"]>;

/** How often the card reads an upgrade that runs, besides the App's live changes. */
const RUNNING_REFRESH_MS = 5_000;

const PHASE_WORDS: Record<Latest["phase"], string> = {
    STOPPING: "stopping the database",
    SAVING: "saving the database for Undo",
    CLONING: "copying the database",
    UPGRADING: "upgrading the data",
    STARTING: "starting the database",
    SWAPPED: "starting the database",
};

/** PostgreSQL takes its releases by itself and upgrades to a major; another engine updates to a release. */
const wordsFor = (appType: string) => ({
    engine: databaseEngineLabel(appType),
    ...(appType === "POSTGRES"
        ? { verb: "Upgrade", doing: "Upgrading", noun: "upgrade" }
        : { verb: "Update", doing: "Updating", noun: "update" }),
});
type Words = ReturnType<typeof wordsFor>;

/**
 * A database's version: once it has run, a button moves it in place to the next one Fastploy offers, saving it first,
 * and Undo brings that copy back for 7 days. While one runs, its step; after one failed, why.
 */
export default function DatabaseVersion({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const params = { appId: app.id };
    const words = wordsFor(app.appType);
    const status = useApiQuery(
        appContracts.getDatabaseUpgrade,
        { params },
        {
            refetchInterval: ({ state }) => (state.data?.latest?.status === "RUNNING" ? RUNNING_REFRESH_MS : false),
        },
    );
    if (status.data === undefined)
        return (
            <VersionCard engine={words.engine}>
                {status.error ? (
                    <ErrorBlock presentation={presentFailure(status.error)} onRetry={status.refetch} />
                ) : (
                    <SkeletonRows label={`Loading the ${words.engine} version`} />
                )}
            </VersionCard>
        );
    if (status.data === null) return null;
    return (
        <VersionCard engine={words.engine}>
            <VersionRow app={app} words={words} status={status.data} readonly={readonly} />
        </VersionCard>
    );
}

function VersionCard({ engine, children }: { engine: string; children: ReactNode }) {
    return (
        <Card>
            <CardHeader>
                <CardTitle>{engine}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">{children}</CardContent>
        </Card>
    );
}

type RowProps = { app: AppExtendedModel; words: Words; status: Status; readonly: boolean };

const seriesOf = (release: string) => release.split(".").slice(0, 2).join(".");

/** A new series may drop a function or a sign-in method an App uses, as MySQL 9.7 dropped MD5(). */
const seriesWords = (engine: string, from: string, to: string) =>
    seriesOf(from) === seriesOf(to)
        ? ""
        : ` ${engine} ${seriesOf(to)} is a new series that may drop what your Apps use: check its release notes first.`;

/** What the confirmation says of a move to `version`: PostgreSQL's data is upgraded first, another engine starts on it. */
function upgradeWords({ engine, noun }: Words, app: AppExtendedModel, from: string, version: string) {
    const stops =
        app.appType === "POSTGRES"
            ? `The database stops for a few minutes while PostgreSQL ${version} upgrades its data in place, with its extensions.`
            : `The database stops for a few minutes and starts again on ${engine} ${version}, with its data.${seriesWords(engine, from, version)}`;
    return `${stops} Fastploy saves it first: Undo ${noun} brings it back on ${engine} ${from} for 7 days. If the ${noun} fails, the database goes back to ${engine} ${from}, as it was.`;
}

function VersionRow({ app, words, status, readonly }: RowProps) {
    const { formatDateTime } = useDateFormat();
    const { latest, undo } = status;
    const running = latest?.status === "RUNNING" ? latest : undefined;
    return (
        <>
            <ReadonlyInfo
                icon={IconDatabaseFilled}
                value={`${words.engine} ${status.version}`}
                detail={detail(status, words, running)}
                action={!readonly && !running && <VersionActions app={app} words={words} status={status} />}
            />
            {undo && !running && (
                <p className="text-copy-13 text-muted-foreground">
                    Undo {words.noun} is possible until {formatDateTime(undo.until)}.
                </p>
            )}
            {latest?.status === "FAILED" && latest.error && (
                <p role="alert" className="text-copy-13 text-destructive">
                    {latest.error}
                </p>
            )}
        </>
    );
}

/** Undo and the move to the next version, each asked first. */
function VersionActions({ app, words, status }: Omit<RowProps, "readonly">) {
    const { formatDateTime } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const upgrade = useApiMutation(appContracts.upgradeDatabase, { problems: "caller" });
    const undo = useApiMutation(appContracts.undoDatabaseUpgrade, { problems: "caller" });
    const params = { appId: app.id };
    const { engine, verb, noun } = words;
    const busy = upgrade.isPending || undo.isPending;
    // PostgreSQL is named by its major, 18, though it runs a release of it, 18.7.
    const from = app.appType === "POSTGRES" ? String(app.postgresMajor) : status.version;

    const confirmUpgrade = async ({ version }: NonNullable<Status["next"]>) => {
        const confirmed = await openDialog({
            title: `${verb} ${app.name} to ${engine} ${version}?`,
            description: upgradeWords(words, app, from, version),
            okButton: `${verb} to ${engine} ${version}`,
        });
        if (confirmed)
            await Toast.fromMutation(
                () => upgrade.mutateAsync({ params, body: { version } }),
                `${verb} started`,
                "Starting…",
            );
    };
    const confirmUndo = async ({ version, until }: NonNullable<Status["undo"]>) => {
        const confirmed = await openDialog({
            title: `Undo the ${noun} of ${app.name}?`,
            description: `The database goes back to ${engine} ${version} with its data as it was right before the ${noun}, which Fastploy keeps until ${formatDateTime(until)}. Everything written since the ${noun} is lost.`,
            okButton: `Undo ${noun}`,
            destructive: true,
        });
        if (confirmed) await Toast.fromMutation(() => undo.mutateAsync({ params }), "Undo started", "Starting…");
    };

    return (
        <>
            {status.undo && (
                <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => status.undo && void confirmUndo(status.undo)}
                >
                    Undo {noun}
                </Button>
            )}
            {status.next && !status.blocked && (
                <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() => status.next && void confirmUpgrade(status.next)}
                >
                    {verb} to {engine} {status.next.version}
                </Button>
            )}
        </>
    );
}

/** The running step, the next version, or that it runs the newest. */
function detail(status: Status, { engine, doing, noun }: Words, running: Latest | undefined) {
    if (running) {
        const what = running.kind === "UNDO" ? `Undoing the ${noun}` : `${doing} to ${engine} ${running.toVersion}`;
        // While a step waits, its first line says why; the Agent's own words follow on the next.
        const waiting = running.error?.split("\n")[0];
        return waiting ? `${what}: ${waiting}` : `${what}: ${PHASE_WORDS[running.phase]}…`;
    }
    if (status.next)
        return [`Update available: ${engine} ${status.next.release}.`, status.blocked].filter(Boolean).join(" ");
    return status.newest ? `The newest ${engine} version Fastploy runs.` : undefined;
}
