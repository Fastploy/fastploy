import {
    IconArrowUpRight,
    IconPackageFilled,
    IconPlayerPlayFilled,
    IconRefresh,
    IconSearchFilled,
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
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ProductIcon } from "@/web/components/custom/product-icons";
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

/** Whether it is on: installed, or chosen before the first deploy. */
const isOn = ({ installedVersion, planned, waiting }: PostgresExtensionModel) =>
    Boolean(installedVersion || planned || waiting);

const GROUPS = ["On", "Popular", "More"] as const;

/** Those that are on first, then the ones people reach for, then the rest. */
function groupOf(extension: PostgresExtensionModel): (typeof GROUPS)[number] {
    if (isOn(extension)) return "On";
    return POSTGRES_EXTENSION_DETAILS[extension.name]?.featured ? "Popular" : "More";
}

function matches(extension: PostgresExtensionModel, query: string) {
    const details = POSTGRES_EXTENSION_DETAILS[extension.name];
    const text = [extension.name, details?.label, details?.description, extension.comment, ...(details?.terms ?? [])];
    return text.some((value) => value?.toLowerCase().includes(query));
}

/** The running database lists its extensions, so a stopped one is the usual reason they can't be read. */
const unread = (error: unknown) => ({ ...presentFailure(error), fix: "Check that the database is running." });

/**
 * Every extension the database offers, as the running database reports it, and the ones it mounts from their own
 * images when turned on. Turning on one PostgreSQL preloads (pg_cron, pgaudit) says first that it restarts the
 * database. Turning one fastploy.yaml lists on or off asks how to keep the change; the file itself removes them from
 * its list, never from the database. Before the first deploy the list is what the database will start with, and a
 * stopped one offers to start.
 */
export default function PostgresExtensions({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const guarded = useFileGuardedSave(app.id);
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const [busy, setBusy] = useState(false);
    const [query, setQuery] = useState("");
    const params = { appId: app.id };
    const stopped = app.desiredState === "STOPPED";
    const extensions = useApiQuery(appContracts.listPostgresExtensions, { params }, { enabled: !stopped });
    const install = useApiMutation(appContracts.installPostgresExtension, { problems: "caller" });
    const remove = useApiMutation(appContracts.removePostgresExtension, { problems: "caller" });
    const value = extensions.data;
    const shown = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return (value ?? [])
            .filter((extension) => !needle || matches(extension, needle))
            .sort((a, b) => a.name.localeCompare(b.name));
    }, [value, query]);
    const choosing = value?.some(({ planned }) => planned !== undefined);

    const toggle = async (extension: PostgresExtensionModel) => {
        const on = isOn(extension);
        const confirmation = toggleConfirmation(app.name, extension);
        if (confirmation && !(await openConfirmDialog(confirmation))) return;
        const words = toggleWords(extension);
        setBusy(true);
        try {
            await guarded([`extensions.${extension.name}`], () =>
                Toast.fromAction(
                    () =>
                        mutationResult(() =>
                            on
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

    if (stopped) return <StoppedDatabase app={app} readonly={readonly} />;
    return (
        // The tab is named Extensions and holds this list alone, so the list carries no heading of its own.
        <section aria-label="Extensions" className="space-y-4">
            {choosing && (
                <p className="text-copy-13 text-muted-foreground">
                    Choose what {app.name} starts with. You can change it any time.
                </p>
            )}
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
                <span className="ms-auto flex min-w-0 items-center gap-2">
                    {!choosing && <MajorLine major={app.postgresMajor} />}
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Refresh extensions"
                        disabled={extensions.isFetching}
                        onClick={() => void extensions.refetch()}
                    >
                        <IconRefresh />
                    </Button>
                </span>
            </div>
            {!value ? (
                extensions.error ? (
                    <ErrorBlock presentation={unread(extensions.error)} onRetry={extensions.refetch} />
                ) : (
                    <SkeletonRows label="Loading extensions" />
                )
            ) : value.length === 0 ? (
                <EmptyState
                    size="sm"
                    icon={IconPackageFilled}
                    title="No extensions yet"
                    description={`${app.name} runs its own image, so they show here once it is deployed.`}
                />
            ) : shown.length === 0 ? (
                <EmptyState size="sm" title={`No extensions match “${query.trim()}”`} />
            ) : (
                GROUPS.map((group) => (
                    <ExtensionGroup
                        key={group}
                        title={group}
                        extensions={shown.filter((extension) => groupOf(extension) === group)}
                        disabled={readonly || busy}
                        onToggle={toggle}
                    />
                ))
            )}
        </section>
    );
}

/** A stopped database can't list its extensions, so the tab says so and starts it. */
function StoppedDatabase({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const start = useApiMutation(appContracts.startApp, { problems: "caller" });
    return (
        <EmptyState
            size="sm"
            icon={ProductIcon.database}
            title={`${app.name} is stopped`}
            description="Start it to see and change its extensions."
            action={
                !readonly && (
                    <Button
                        variant="outline"
                        size="sm"
                        disabled={start.isPending}
                        onClick={() =>
                            void Toast.fromMutation(
                                () => start.mutateAsync({ params: { appId: app.id } }),
                                `${app.name} started`,
                            )
                        }
                    >
                        <IconPlayerPlayFilled /> Start
                    </Button>
                )
            }
        />
    );
}

/** The extensions that are on, the popular ones or the rest, under their name; nothing while there is none. */
function ExtensionGroup({
    title,
    extensions,
    disabled,
    onToggle,
}: {
    title: string;
    extensions: PostgresExtensionModel[];
    disabled: boolean;
    onToggle: (extension: PostgresExtensionModel) => Promise<void>;
}) {
    if (extensions.length === 0) return null;
    return (
        <div className="space-y-2">
            <p aria-hidden="true" className="text-label-12 text-muted-foreground">
                {title}
            </p>
            <ListRowGroup role="group" aria-label={`${title} extensions`}>
                {extensions.map((extension) => (
                    <ExtensionRow
                        key={extension.name}
                        extension={extension}
                        disabled={disabled}
                        onToggle={() => void onToggle(extension)}
                    />
                ))}
            </ListRowGroup>
        </div>
    );
}

/** The database's PostgreSQL major, and the release each deploy runs. */
function MajorLine({ major }: { major?: number | null }) {
    if (!isPostgresMajor(major)) return null;
    return (
        <p className="min-w-0 text-copy-12 text-muted-foreground">
            PostgreSQL {major}: each deploy runs its newest release, {postgresVersion(major)}.
        </p>
    );
}

/**
 * What to ask before turning an extension on or off: removing one always, adding one only when it restarts. A choice
 * made before the first deploy asks nothing, nor does taking it back before it was added.
 */
function toggleConfirmation(appName: string, extension: PostgresExtensionModel) {
    if (extension.planned !== undefined || extension.waiting) return undefined;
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
    if (extension.planned || extension.waiting) return { pending: `Leaving out ${label}…`, done: `${label} left out` };
    if (extension.planned === false)
        return { pending: `Choosing ${label}…`, done: `${label} is added at the first deploy` };
    if (extension.installedVersion) return { pending: `Removing ${label}…`, done: `${label} removed` };
    const pending = extension.restarts ? `Restarting to turn on ${label}…` : `Installing ${label}…`;
    return { pending, done: `${label} installed` };
}

/** Its version, nothing before the first deploy, or for one the database mounts when turned on, whether that restarts it. */
function versionLine(extension: PostgresExtensionModel) {
    if (extension.planned !== undefined) return undefined;
    if (extension.waiting) return extension.problem ? undefined : "Being added";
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
    const on = isOn(extension);
    const version = versionLine(extension);
    return (
        <ListRow className="gap-3">
            <IconPackageFilled
                className={cn("size-4 shrink-0", on ? "text-success" : "text-muted-foreground")}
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
                    <span>{details?.description ?? extension.comment}</span>
                    {version && (
                        <>
                            {" "}
                            · <span>{version}</span>
                        </>
                    )}
                </p>
                {extension.problem && (
                    <p className="text-copy-13 text-danger-text">
                        Not added yet: {extension.problem} Fastploy tries again every minute.
                    </p>
                )}
            </div>
            {details?.docs && (
                <Button variant="ghost" size="xs" className="shrink-0" asChild>
                    <a href={details.docs} target="_blank" rel="noreferrer" aria-label={`${label} documentation`}>
                        Docs <IconArrowUpRight />
                    </a>
                </Button>
            )}
            <Switch aria-label={`Enable ${label}`} checked={on} disabled={disabled} onCheckedChange={onToggle} />
        </ListRow>
    );
}
