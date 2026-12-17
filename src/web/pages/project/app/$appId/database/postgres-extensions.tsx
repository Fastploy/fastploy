import {
    IconArrowsMinimize,
    IconBinaryTreeFilled,
    IconBulbFilled,
    IconChartPieFilled,
    IconClipboardTextFilled,
    IconClockFilled,
    IconExternalLinkFilled,
    IconFileCodeFilled,
    IconIdBadgeFilled,
    IconLayoutRowsFilled,
    IconLockFilled,
    IconMapRouteFilled,
    IconMessageLanguageFilled,
    IconPuzzleFilled,
    IconRefresh,
    IconSearchFilled,
    IconSparklesFilled,
    IconSquareLetterAFilled,
    IconWandFilled,
    IconWorldFilled,
    IconZoomScanFilled,
} from "@tabler/icons-react";
import { useMemo, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import {
    POSTGRES_EXTENSION_DETAILS,
    type PostgresExtensionModel,
    postgresExtensionLabel,
} from "@/shared/model/postgres-database.model";
import { isPostgresMajor, postgresVersion } from "@/shared/postgres/postgres-catalog";
import EmptyState from "@/web/components/custom/empty-state";
import RetryNotice from "@/web/components/custom/retry-notice";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { Switch } from "@/web/components/ui/switch";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { mutationResult } from "@/web/lib/api/use-api-form";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { FileMark, useFileGuardedSave } from "../managed-by-file";

const ICONS: Record<string, typeof IconPuzzleFilled> = {
    vector: IconSparklesFilled,
    postgis: IconWorldFilled,
    pgrouting: IconMapRouteFilled,
    pg_trgm: IconZoomScanFilled,
    "uuid-ossp": IconIdBadgeFilled,
    pgcrypto: IconLockFilled,
    citext: IconSquareLetterAFilled,
    hstore: IconFileCodeFilled,
    pg_cron: IconClockFilled,
    pg_stat_statements: IconChartPieFilled,
    pg_partman: IconLayoutRowsFilled,
    hypopg: IconBulbFilled,
    pg_repack: IconArrowsMinimize,
    pgaudit: IconClipboardTextFilled,
    unaccent: IconMessageLanguageFilled,
    fuzzystrmatch: IconWandFilled,
    ltree: IconBinaryTreeFilled,
};

/** Installed first, then the ones people reach for, then the rest by name. */
function rank(extension: PostgresExtensionModel) {
    if (extension.installedVersion) return 0;
    return POSTGRES_EXTENSION_DETAILS[extension.name]?.featured ? 1 : 2;
}

function matches(extension: PostgresExtensionModel, query: string) {
    const details = POSTGRES_EXTENSION_DETAILS[extension.name];
    const text = [extension.name, details?.label, details?.description, extension.comment, ...(details?.terms ?? [])];
    return text.some((value) => value?.toLowerCase().includes(query));
}

/**
 * Every extension the database offers, as the running database reports it, and the ones it mounts from their own
 * images when turned on. Turning on one PostgreSQL preloads (pg_cron, pgaudit) says first that it restarts the
 * database. Turning one fastploy.yaml lists on or off asks how to keep the change; the file itself removes them from
 * its list, never from the database.
 */
export default function PostgresExtensions({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const guarded = useFileGuardedSave(app.id);
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const [busy, setBusy] = useState(false);
    const [query, setQuery] = useState("");
    const params = { appId: app.id };
    const extensions = useApiQuery(appContracts.listPostgresExtensions, { params });
    const install = useApiMutation(appContracts.installPostgresExtension, { problems: "caller" });
    const remove = useApiMutation(appContracts.removePostgresExtension, { problems: "caller" });
    const value = extensions.data;
    const refresh = async () => {
        await extensions.refetch();
    };
    const loadError = extensions.error
        ? `${presentFailure(extensions.error).summary} Check that the database is running, then retry.`
        : undefined;
    const shown = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return (value ?? [])
            .filter((extension) => !needle || matches(extension, needle))
            .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    }, [value, query]);

    const toggle = async (extension: PostgresExtensionModel) => {
        const installed = Boolean(extension.installedVersion);
        const confirmation = toggleConfirmation(app.name, extension);
        if (confirmation && !(await openConfirmDialog(confirmation))) return;
        const words = toggleWords(extension);
        setBusy(true);
        try {
            await guarded([`extensions.${extension.name}`], () =>
                Toast.fromAction(
                    () =>
                        mutationResult(() =>
                            installed
                                ? remove.mutateAsync({ params, query: { name: extension.name } })
                                : install.mutateAsync({ params, body: { name: extension.name } }),
                        ),
                    words.done,
                    words.pending,
                ),
            );
        } finally {
            setBusy(false);
        }
    };

    return (
        // The tab is named Extensions and holds this list alone, so the list carries no heading of its own.
        <section aria-label="Extensions" className="space-y-4">
            <div className="toolbar">
                <div className="relative w-60 max-w-full shrink-0">
                    <IconSearchFilled className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2 size-4 text-muted-foreground" />
                    <Input
                        aria-label="Search extensions"
                        placeholder="Search extensions"
                        className="w-full pl-8"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                    />
                </div>
                <MajorLine major={app.postgresMajor} />
                <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Refresh extensions"
                    disabled={extensions.isFetching}
                    onClick={() => void refresh()}
                >
                    <IconRefresh />
                </Button>
            </div>
            {loadError ? (
                <RetryNotice message={loadError} onRetry={refresh} />
            ) : !value ? (
                <SkeletonRows label="Loading extensions" />
            ) : shown.length === 0 ? (
                <EmptyState size="sm" title={`No extensions match “${query.trim()}”`} />
            ) : (
                <ListRowGroup aria-label="PostgreSQL extensions">
                    {shown.map((extension) => (
                        <ExtensionRow
                            key={extension.name}
                            extension={extension}
                            disabled={readonly || busy}
                            onToggle={() => void toggle(extension)}
                        />
                    ))}
                </ListRowGroup>
            )}
        </section>
    );
}

/** The database's PostgreSQL major, and the release each deploy runs. */
function MajorLine({ major }: { major?: number | null }) {
    if (!isPostgresMajor(major)) return null;
    return (
        <p className="ms-auto text-copy-13 text-muted-foreground">
            PostgreSQL {major}: each deploy runs its newest release, {postgresVersion(major)}.
        </p>
    );
}

/** What to ask before turning an extension on or off: removing one always, adding one only when it restarts. */
function toggleConfirmation(appName: string, extension: PostgresExtensionModel) {
    const label = postgresExtensionLabel(extension.name);
    if (extension.installedVersion) {
        const removal = POSTGRES_EXTENSION_DETAILS[extension.name]?.removal;
        return {
            title: `Remove ${label}?`,
            description: `${removal ? `${removal} ` : ""}Queries that use ${label} stop working.`,
            okButton: "Remove extension",
            destructive: true,
        };
    }
    if (!extension.restarts) return undefined;
    return {
        title: `Restart ${appName} to turn on ${label}?`,
        description: `PostgreSQL loads ${label} when it starts, so the database restarts once, for a few seconds. Connections drop and reconnect; no data is lost.`,
        okButton: "Restart and turn on",
    };
}

/** The toast's words while an extension turns on or off, and once it did. */
function toggleWords(extension: PostgresExtensionModel) {
    const label = postgresExtensionLabel(extension.name);
    if (extension.installedVersion) return { pending: `Removing ${label}…`, done: `${label} removed` };
    const pending = extension.restarts ? `Restarting to turn on ${label}…` : `Installing ${label}…`;
    return { pending, done: `${label} installed` };
}

/** Its version, or for one the database mounts when turned on, whether that restarts it. */
function versionLine(extension: PostgresExtensionModel) {
    if (extension.installedVersion) return `Version ${extension.installedVersion} · in ${extension.schema}`;
    const restart = extension.restarts ? "Turning it on restarts the database once" : undefined;
    if (!extension.defaultVersion) return restart ?? "Added to the database when turned on, without a restart";
    return restart ? `Version ${extension.defaultVersion} · ${restart}` : `Version ${extension.defaultVersion}`;
}

function ExtensionRow({
    extension,
    disabled,
    onToggle,
}: {
    extension: PostgresExtensionModel;
    disabled: boolean;
    onToggle: () => void;
}) {
    const details = POSTGRES_EXTENSION_DETAILS[extension.name];
    const label = postgresExtensionLabel(extension.name);
    const installed = Boolean(extension.installedVersion);
    const Icon = ICONS[extension.name] ?? IconPuzzleFilled;
    return (
        <ListRow className="gap-3">
            <Icon
                className={cn("size-4 shrink-0", installed ? "text-success" : "text-muted-foreground")}
                aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2">
                    <span className="text-heading-14">{label}</span>
                    <FileMark fields={[`extensions.${extension.name}`]} />
                    {label !== extension.name && (
                        <code className="text-label-12 text-muted-foreground">{extension.name}</code>
                    )}
                </div>
                <p className="truncate text-copy-13 text-muted-foreground">
                    <span>{details?.description ?? extension.comment}</span> · <span>{versionLine(extension)}</span>
                </p>
            </div>
            {details?.docs && (
                <Button variant="ghost" size="sm" className="shrink-0" asChild>
                    <a href={details.docs} target="_blank" rel="noreferrer" aria-label={`${label} documentation`}>
                        Docs <IconExternalLinkFilled />
                    </a>
                </Button>
            )}
            <Switch aria-label={`Enable ${label}`} checked={installed} disabled={disabled} onCheckedChange={onToggle} />
        </ListRow>
    );
}
