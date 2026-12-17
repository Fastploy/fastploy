import { zodResolver } from "@hookform/resolvers/zod";
import { IconAlertTriangleFilled } from "@tabler/icons-react";
import { useState, useTransition } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { computeContracts } from "@/shared/contracts/app/compute";
import {
    type SystemUpdateAction,
    type SystemUpdateRunView,
    type SystemUpdateSettingsModel,
    type SystemUpdatesView,
    systemUpdateActionLabels,
    systemUpdateSettingsZodModel,
} from "@/shared/model/system-updates.model";
import { formatWindowStart, weekdayNames } from "@/shared/utils/restart-window.utils";
import { FilterPicker, SearchPicker } from "@/web/components/custom/filter-picker";
import { MoreRows } from "@/web/components/custom/list-limit";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { StatusWord } from "@/web/components/custom/status-word";
import type { WordTone } from "@/web/components/custom/status-word.utils";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { UnsavedChangesFooter } from "@/web/components/custom/unsaved-changes-footer";
import { Button } from "@/web/components/ui/button";
import {
    Form,
    FormControl,
    FormDescription,
    FormField,
    FormItem,
    FormLabel,
    FormMessage,
} from "@/web/components/ui/form";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Switch } from "@/web/components/ui/switch";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { Loaded } from "./security-queries";

/** While a run is going, the runs are read this often so each step's result appears. */
const REFRESH_MS = 5_000;
const EVERY_SERVER = "every";
// Browsers list IANA zones without UTC, the default window's zone, so it goes first.
const zones = [
    "UTC",
    ...(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : []).filter(
        (zone) => zone !== "UTC",
    ),
].map((zone) => ({ value: zone, label: zone }));
const hours = Array.from({ length: 24 }, (_, hour) => ({
    value: String(hour),
    label: `${String(hour).padStart(2, "0")}:00`,
}));

const stateBadges: Record<string, { label: string; tone: WordTone }> = {
    RUNNING: { label: "Running", tone: "warn" },
    COMPLETED: { label: "Done", tone: "ok" },
    FAILED: { label: "Failed", tone: "danger" },
    PENDING: { label: "Waiting", tone: "off" },
    RESTARTING: { label: "Restarting", tone: "warn" },
    CHECKING: { label: "Checking", tone: "warn" },
    COMMITTING: { label: "Keeping kernel", tone: "warn" },
    SETTLING: { label: "Starting Apps", tone: "warn" },
    DONE: { label: "Done", tone: "ok" },
    SKIPPED: { label: "Not needed", tone: "off" },
};
/** A step still waiting when its run ended never ran: a step before it failed. */
const notRun = { label: "Did not run", tone: "off" } as const;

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
        <div className="cp-upd">
            <UpdateSettings computeId={computeId} view={view} />
            <KernelNotes notes={view.kernelNotes} />
            <UpdateNow computeId={computeId} view={view} running={running} />
            <section className="section">
                <div className="section-head">
                    <h2>Runs</h2>
                </div>
                <UpdateHistory runs={view.runs} />
            </section>
        </div>
    );
}

/** Kernels that did not boot on a Server, so its restarts skip them: said where the person can act on it. */
function KernelNotes({ notes }: { notes: string[] }) {
    if (notes.length === 0) return null;
    return (
        <section className="section">
            <div className="section-head">
                <h2>Kernels that did not boot</h2>
                <span className="count">Restarts skip these kernels until a newer one is installed.</span>
            </div>
            <div className="list-group">
                {notes.map((note) => (
                    <div key={note} className="row cp-kernel">
                        <IconAlertTriangleFilled aria-hidden className="text-warn-text" />
                        <span>{note}</span>
                    </div>
                ))}
            </div>
        </section>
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
        onSuccess: () => toast.success("Update settings saved"),
    });
    const restarts = form.watch("automaticRestarts") || form.watch("monthlyUpdates");
    return (
        <section className="section first">
            <div className="section-head">
                <h2>Automatic updates</h2>
                <span className="count">
                    {view.nextWindow
                        ? `Next restart window: ${formatWindowStart(new Date(view.nextWindow), view.settings.timeZone)}`
                        : "No restart window set."}
                </span>
            </div>
            <Form {...form}>
                <form onSubmit={Actions.handler(save.submit)}>
                    <div className="list-group">
                        <SwitchRow
                            form={form}
                            name="automaticSecurityUpdates"
                            label="Automatic security updates"
                            description="Install security fixes every day, without restarting."
                        />
                        <SwitchRow
                            form={form}
                            name="automaticRestarts"
                            label="Automatic restarts"
                            description="Restart Servers that need it during the restart window, one at a time."
                        />
                        <SwitchRow
                            form={form}
                            name="monthlyUpdates"
                            label="Monthly updates"
                            description="Install all updates in the first restart window of each month."
                        />
                        {restarts && <WindowFields form={form} />}
                    </div>
                    <UnsavedChangesFooter
                        dirty={form.formState.isDirty}
                        onDiscard={() => form.reset(view.settings)}
                        error={save.problem?.summary}
                    >
                        <SubmitButton pending={save.isPending}>Save changes</SubmitButton>
                    </UnsavedChangesFooter>
                </form>
            </Form>
        </section>
    );
}

type SwitchName = "automaticSecurityUpdates" | "automaticRestarts" | "monthlyUpdates";

function SwitchRow({
    form,
    name,
    label,
    description,
}: {
    form: ReturnType<typeof useForm<SystemUpdateSettingsModel>>;
    name: SwitchName;
    label: string;
    description: string;
}) {
    return (
        <FormField
            control={form.control}
            name={name}
            render={({ field }) => (
                <FormItem className="row cp-upd-row flex-row items-center gap-4">
                    <div className="cp-upd-text">
                        <FormLabel>{label}</FormLabel>
                        <FormDescription>{description}</FormDescription>
                    </div>
                    <FormControl>
                        <Switch checked={!!field.value} onCheckedChange={field.onChange} />
                    </FormControl>
                </FormItem>
            )}
        />
    );
}

function WindowFields({ form }: { form: ReturnType<typeof useForm<SystemUpdateSettingsModel>> }) {
    return (
        <fieldset className="row cp-win-row">
            <legend className="cp-upd-text">
                <span className="cp-upd-label">
                    Restart window
                    <HelpHint label="When Servers restart">
                        One at a time. Apps with Replicas on other Servers keep serving from them; the others are down
                        for a few minutes.
                    </HelpHint>
                </span>
                <span className="cp-upd-desc">For automatic restarts and monthly updates</span>
            </legend>
            <div className="cp-win-picks">
                <FormField
                    control={form.control}
                    name="restartDay"
                    render={({ field }) => (
                        <FormItem className="gap-1">
                            <FilterPicker
                                label="Day"
                                value={String(field.value)}
                                onChange={(value) => field.onChange(Number(value))}
                                choices={weekdayNames.map((day, index) => ({ value: String(index), label: day }))}
                            />
                            <FormMessage />
                        </FormItem>
                    )}
                />
                <FormField
                    control={form.control}
                    name="restartHour"
                    render={({ field }) => (
                        <FormItem className="gap-1">
                            <FilterPicker
                                label="Time"
                                value={String(field.value)}
                                onChange={(value) => field.onChange(Number(value))}
                                choices={hours}
                            />
                            <FormMessage />
                        </FormItem>
                    )}
                />
                <FormField
                    control={form.control}
                    name="timeZone"
                    render={({ field }) => (
                        <FormItem className="gap-1">
                            <SearchPicker
                                label="Time zone"
                                value={field.value}
                                onChange={field.onChange}
                                choices={zones}
                                searchLabel="Search time zones"
                            />
                            <FormMessage />
                        </FormItem>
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
        <section className="section">
            <div className="section-head">
                <h2>Update now</h2>
                <span className="count">Install updates or restart outside the restart window.</span>
            </div>
            <div className="cp-now-row">
                <div className="cp-now-pick">
                    <FilterPicker
                        label="Update"
                        hideLabel
                        value={action}
                        onChange={(value) => setAction(value as SystemUpdateAction)}
                        choices={Object.entries(systemUpdateActionLabels).map(([value, label]) => ({ value, label }))}
                    />
                </div>
                <div className="cp-now-pick">
                    <FilterPicker
                        label="Servers"
                        hideLabel
                        value={target}
                        onChange={setTarget}
                        choices={[
                            { value: EVERY_SERVER, label: "Every Server" },
                            ...view.serverOptions.map((server) => ({ value: server.id, label: server.name })),
                        ]}
                    />
                </div>
                <Button variant="outline" onClick={() => void start()} disabled={pending || running}>
                    {running ? "An update is running" : "Start"}
                </Button>
            </div>
        </section>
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

const RUNS_SHOWN = 5;

function UpdateHistory({ runs }: { runs: SystemUpdateRunView[] }) {
    if (runs.length === 0) {
        return (
            <div className="list-group">
                <p className="cp-empty-line">
                    <span className="cp-upd-label">No updates yet</span>
                    Runs from the restart window and the ones you start appear here.
                </p>
            </div>
        );
    }
    return (
        <div className="list-group">
            <MoreRows limit={RUNS_SHOWN} noun="runs" rows={runs.map((run) => <RunRow key={run.id} run={run} />)} />
        </div>
    );
}

function RunRow({ run }: { run: SystemUpdateRunView }) {
    const badge = stateBadges[run.state];
    return (
        <div className="cp-run">
            <div className="cp-run-head">
                <span className="cp-run-who">
                    {run.trigger === "WINDOW" ? "Restart window" : `Started by ${run.requestedByEmail ?? "someone"}`}
                </span>
                <StatusWord tone={badge.tone}>{badge.label}</StatusWord>
                <RelativeTime at={run.createdAt} className="cp-run-when" />
            </div>
            {run.lastError && !run.steps.some((step) => step.error) && (
                <p className="cp-run-err text-danger-text">{run.lastError}</p>
            )}
            <ul className="cp-run-steps">
                {run.steps.map((step) => {
                    const stepBadge =
                        run.state !== "RUNNING" && step.state === "PENDING" ? notRun : stateBadges[step.state];
                    return (
                        <li key={step.id} className="cp-run-step">
                            <span className="mono">{step.serverName}</span>
                            <span className="cp-quiet">{systemUpdateActionLabels[step.action]}</span>
                            <StatusWord tone={stepBadge.tone}>{stepBadge.label}</StatusWord>
                            {step.kernelTarget && step.kernelTarget !== step.kernelBefore && (
                                <span className="cp-run-line mono cp-quiet">
                                    Kernel {step.kernelBefore} → {step.kernelTarget}
                                </span>
                            )}
                            {step.waitingFor && <span className="cp-run-line cp-quiet">{step.waitingFor}</span>}
                            {step.error && <span className="cp-run-line text-danger-text">{step.error}</span>}
                            {step.output && (
                                <details className="cp-run-line cp-sec-more">
                                    <summary>Output</summary>
                                    <pre className="cp-run-out mono">{step.output}</pre>
                                </details>
                            )}
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}
