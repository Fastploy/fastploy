import { zodResolver } from "@hookform/resolvers/zod";
import { useState, useTransition } from "react";
import { useForm } from "react-hook-form";
import { computeContracts } from "@/shared/contracts/app/compute";
import { formatRelativeTime } from "@/shared/format/date";
import {
    type SystemUpdateAction,
    type SystemUpdateRunView,
    type SystemUpdateSettingsModel,
    type SystemUpdatesView,
    systemUpdateActionLabels,
    systemUpdateSettingsZodModel,
} from "@/shared/model/system-updates.model";
import { formatWindowStart, weekdayNames } from "@/shared/utils/restart-window.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import EmptyState from "@/web/components/custom/empty-state";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { SearchableSelect } from "@/web/components/custom/searchable-select";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { SwitchFormField } from "@/web/components/custom/switch-form-field";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { Loaded } from "./security-queries";

/** While a run is going, the runs are read this often so each step's result appears. */
const REFRESH_MS = 5_000;
const EVERY_SERVER = "every";
// Browsers list IANA zones without UTC, the default window's zone, so it goes first.
const timeZones = [
    "UTC",
    ...(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : []).filter(
        (zone) => zone !== "UTC",
    ),
];

const stateBadges: Record<string, { label: string; tone: "success" | "neutral" | "destructive" | "warning" }> = {
    RUNNING: { label: "Running", tone: "neutral" },
    COMPLETED: { label: "Done", tone: "success" },
    FAILED: { label: "Failed", tone: "destructive" },
    PENDING: { label: "Waiting", tone: "neutral" },
    RESTARTING: { label: "Restarting", tone: "neutral" },
    CHECKING: { label: "Checking", tone: "neutral" },
    COMMITTING: { label: "Keeping kernel", tone: "neutral" },
    SETTLING: { label: "Starting Apps", tone: "neutral" },
    DONE: { label: "Done", tone: "success" },
    SKIPPED: { label: "Not needed", tone: "neutral" },
};
/** A step still waiting when its run ended never ran: a step before it failed. */
const notRun = { label: "Did not run", tone: "neutral" } as const;
const busyStates = new Set(["RUNNING", "RESTARTING", "CHECKING", "COMMITTING", "SETTLING"]);

const isRunning = (view: SystemUpdatesView) => view.runs.some((run) => run.state === "RUNNING");

export default function SystemUpdates({ computeId }: { computeId: string }) {
    const query = useApiQuery(
        computeContracts.getSystemUpdates,
        { params: { computeId } },
        { refetchInterval: ({ state }) => (state.data && isRunning(state.data) ? REFRESH_MS : false) },
    );
    return <Loaded query={query}>{(view) => <UpdatesContent computeId={computeId} view={view} />}</Loaded>;
}

function UpdatesContent({ computeId, view }: { computeId: string; view: SystemUpdatesView }) {
    const running = isRunning(view);
    return (
        <div className="grid gap-6">
            <UpdateSettings computeId={computeId} view={view} />
            <KernelNotes notes={view.kernelNotes} />
            <UpdateNow computeId={computeId} view={view} running={running} />
            <UpdateHistory runs={view.runs} />
        </div>
    );
}

/** Kernels that did not boot on a Server, so its restarts skip them: said where the person can act on it. */
function KernelNotes({ notes }: { notes: string[] }) {
    if (notes.length === 0) return null;
    return (
        <Card>
            <CardHeader>
                <CardTitle>Kernels that did not boot</CardTitle>
                <CardDescription>Restarts skip these kernels until a newer one is installed.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-2 text-sm">
                {notes.map((note) => (
                    <p key={note}>{note}</p>
                ))}
            </CardContent>
        </Card>
    );
}

function UpdateSettings({ computeId, view }: { computeId: string; view: SystemUpdatesView }) {
    const form = useForm<SystemUpdateSettingsModel>({
        resolver: zodResolver(systemUpdateSettingsZodModel),
        defaultValues: view.settings,
    });
    const save = useApiForm(computeContracts.saveSystemUpdateSettings, {
        form,
        input: (values) => ({ params: { computeId }, body: values }),
    });
    const restarts = form.watch("automaticRestarts") || form.watch("monthlyUpdates");
    return (
        <SettingsFormCard
            title="Automatic updates"
            description={
                view.nextWindow
                    ? `Next restart window: ${formatWindowStart(new Date(view.nextWindow), view.settings.timeZone)}`
                    : "No restart window set."
            }
            form={form}
            mutation={save}
            saved="Update settings saved"
        >
            <SwitchFormField
                control={form.control}
                name="automaticSecurityUpdates"
                label="Automatic security updates"
                description="Install security fixes every day, without restarting."
            />
            <SwitchFormField
                control={form.control}
                name="automaticRestarts"
                label="Automatic restarts"
                description="Restart Servers that need it during the restart window, one at a time."
            />
            <SwitchFormField
                control={form.control}
                name="monthlyUpdates"
                label="Monthly updates"
                description="Install all updates in the first restart window of each month."
            />
            {restarts && <WindowFields form={form} />}
        </SettingsFormCard>
    );
}

function WindowFields({ form }: { form: ReturnType<typeof useForm<SystemUpdateSettingsModel>> }) {
    return (
        <fieldset className="space-y-2">
            <legend className="text-label-14 text-foreground">Restart window</legend>
            <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.5fr)]">
                <LabeledFormField
                    control={form.control}
                    name="restartDay"
                    label={<>Day</>}
                    render={({ field }) => (
                        <ChoiceSelect
                            value={String(field.value)}
                            onValueChange={(value) => field.onChange(Number(value))}
                            formControl
                            options={weekdayNames.map((day, index) => ({ value: String(index), label: day }))}
                        />
                    )}
                />
                <LabeledFormField
                    control={form.control}
                    name="restartHour"
                    label={<>Time</>}
                    render={({ field }) => (
                        <ChoiceSelect
                            value={String(field.value)}
                            onValueChange={(value) => field.onChange(Number(value))}
                            formControl
                            options={Array.from({ length: 24 }, (_, hour) => ({
                                value: String(hour),
                                label: `${String(hour).padStart(2, "0")}:00`,
                            }))}
                        />
                    )}
                />
                <LabeledFormField
                    control={form.control}
                    name="timeZone"
                    label={<>Time zone</>}
                    render={({ field }) => (
                        <SearchableSelect
                            value={field.value}
                            onChange={field.onChange}
                            placeholder="Choose a time zone"
                            items={timeZones.map((zone) => ({ value: zone, label: zone }))}
                        />
                    )}
                />
            </div>
        </fieldset>
    );
}

function UpdateNow({ computeId, view, running }: { computeId: string; view: SystemUpdatesView; running: boolean }) {
    const confirm = useConfirmDialog((state) => state.openConfirmDialog);
    const startUpdate = useApiMutation(computeContracts.startSystemUpdate, { problems: "caller" });
    const [action, setAction] = useState<SystemUpdateAction>("UPDATE_SECURITY");
    const [target, setTarget] = useState(EVERY_SERVER);
    const [pending, startTransition] = useTransition();
    const start = async () => {
        const confirmed = await confirm({
            title: `${systemUpdateActionLabels[action]} now?`,
            description: confirmDescription(action, target, view.serverOptions),
            okButton: "Start",
        });
        if (!confirmed) return;
        startTransition(async () => {
            await Toast.fromMutation(
                () =>
                    startUpdate.mutateAsync({
                        params: { computeId },
                        body: { action, serverId: target === EVERY_SERVER ? null : target },
                    }),
                "Update started",
            );
        });
    };
    return (
        <Card>
            <CardHeader>
                <CardTitle>Update now</CardTitle>
                <CardDescription>Install updates or restart outside the restart window.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap items-end gap-3">
                <div className="min-w-48 flex-1">
                    <ChoiceSelect
                        value={action}
                        onValueChange={(value) => setAction(value as SystemUpdateAction)}
                        triggerProps={{ "aria-label": "Update" }}
                        options={Object.entries(systemUpdateActionLabels).map(([value, label]) => ({ value, label }))}
                    />
                </div>
                <div className="min-w-48 flex-1">
                    <ChoiceSelect
                        value={target}
                        onValueChange={setTarget}
                        triggerProps={{ "aria-label": "Servers" }}
                        options={[
                            { value: EVERY_SERVER, label: "Every Server" },
                            ...view.serverOptions.map((server) => ({ value: server.id, label: server.name })),
                        ]}
                    />
                </div>
                <Button onClick={() => void start()} disabled={pending || running}>
                    {running ? "An update is running" : "Start"}
                </Button>
            </CardContent>
        </Card>
    );
}

/**
 * What a run will do, in one line. Before a restart, web traffic leaves the Server: an App with Replicas on another
 * Apps Server keeps serving from them, and the others are down until it is back. Build and Web traffic Servers run no
 * Apps.
 */
function confirmDescription(action: SystemUpdateAction, target: string, servers: SystemUpdatesView["serverOptions"]) {
    const server = servers.find(({ id }) => id === target);
    if (action !== "RESTART" && action !== "RESTART_IF_NEEDED")
        return target === EVERY_SERVER ? "Runs on every Server, one at a time." : `Runs on ${server?.name}.`;
    const elsewhere = servers.filter(({ roles }) => roles.includes("general")).length > 1;
    const one = servers.length === 1 ? servers[0] : server;
    if (one && !one.roles.includes("general")) return `${one.name} restarts. It runs no Apps.`;
    const apps = elsewhere
        ? "Apps with Replicas on other Servers keep serving from them; the others are down for a few minutes."
        : "Apps are down for a few minutes.";
    return one ? `${one.name} restarts. ${apps}` : `Servers restart one at a time. ${apps}`;
}

function UpdateHistory({ runs }: { runs: SystemUpdateRunView[] }) {
    const paged = usePagedItems(runs);
    if (runs.length === 0) {
        return (
            <EmptyState
                size="sm"
                title="No updates yet"
                description="Runs from the restart window and the ones you start appear here."
            />
        );
    }
    return (
        <div>
            <ListRowGroup>
                {paged.items.map((run) => (
                    <RunRow key={run.id} run={run} />
                ))}
            </ListRowGroup>
            {paged.pager}
        </div>
    );
}

function RunRow({ run }: { run: SystemUpdateRunView }) {
    const { formatDateTime } = useDateFormat();
    const badge = stateBadges[run.state];
    return (
        <ListRow density="comfortable" className="flex-col items-stretch gap-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-label-14 text-foreground">
                    {run.trigger === "WINDOW" ? "Restart window" : `Started by ${run.requestedByEmail ?? "someone"}`}
                </span>
                <StatusBadge tone={badge.tone} busy={run.state === "RUNNING"}>
                    {badge.label}
                </StatusBadge>
                <span className="ml-auto text-copy-13 text-muted-foreground" title={formatDateTime(run.createdAt)}>
                    {formatRelativeTime(run.createdAt)}
                </span>
            </div>
            {run.lastError && !run.steps.some((step) => step.error) && (
                <p className="text-copy-13 text-danger">{run.lastError}</p>
            )}
            <ul className="space-y-2">
                {run.steps.map((step) => {
                    const stepBadge =
                        run.state !== "RUNNING" && step.state === "PENDING" ? notRun : stateBadges[step.state];
                    return (
                        <li key={step.id} className="text-copy-13">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="font-mono text-foreground">{step.serverName}</span>
                                <span className="text-muted-foreground">{systemUpdateActionLabels[step.action]}</span>
                                <StatusBadge size="sm" tone={stepBadge.tone} busy={busyStates.has(step.state)}>
                                    {stepBadge.label}
                                </StatusBadge>
                            </div>
                            {step.kernelTarget && step.kernelTarget !== step.kernelBefore && (
                                <p className="font-mono text-label-12 text-muted-foreground">
                                    Kernel {step.kernelBefore} → {step.kernelTarget}
                                </p>
                            )}
                            {step.waitingFor && <p className="text-muted-foreground">{step.waitingFor}</p>}
                            {step.error && <p className="text-danger">{step.error}</p>}
                            {step.output && (
                                <details className="mt-1">
                                    <summary className="cursor-pointer text-muted-foreground">Output</summary>
                                    <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-surface-input p-3 font-mono text-label-12 text-muted-foreground">
                                        {step.output}
                                    </pre>
                                </details>
                            )}
                        </li>
                    );
                })}
            </ul>
        </ListRow>
    );
}
