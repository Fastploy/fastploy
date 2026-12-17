import { IconChevronRight, IconRefresh } from "@tabler/icons-react";
import type { ReactNode } from "react";
import {
    type MaintenanceRunView,
    maintenanceComponentLabels,
    type OperatorMaintenanceView,
} from "@/shared/model/maintenance.model";
import EmptyState from "@/web/components/custom/empty-state";
import { MoreRows } from "@/web/components/custom/list-limit";
import { ConsoleSection, HelpDot, StateMark, Tip, When, Word } from "../../console-ui";

type Mark = "off" | "check" | "cross" | "busy";
type State = { label: string; mark: Mark; tone?: "danger" | "warn" };

const RUN_STATES: Record<MaintenanceRunView["state"], State> = {
    RUNNING: { label: "Running", mark: "busy", tone: "warn" },
    COMPLETED: { label: "Done", mark: "check" },
    FAILED: { label: "Failed", mark: "cross", tone: "danger" },
    SUPERSEDED: { label: "Replaced by a newer version", mark: "off" },
};

const STEP_STATES: Record<MaintenanceRunView["steps"][number]["state"], State> = {
    PENDING: { label: "Waiting", mark: "off" },
    DRAINING: { label: "Moving Apps", mark: "busy", tone: "warn" },
    UPDATING: { label: "Updating", mark: "busy", tone: "warn" },
    DONE: { label: "Done", mark: "check" },
    SKIPPED: { label: "Not needed", mark: "off" },
    FAILED: { label: "Failed", mark: "cross", tone: "danger" },
};
/** A step still waiting when its run ended never ran: a step before it failed. */
const NOT_RUN: State = { label: "Did not run", mark: "off" };

function StateWord({ state }: { state: State }) {
    return (
        <Word mark={<StateMark kind={state.mark} />} tone={state.tone}>
            {state.label}
        </Word>
    );
}

/**
 * Fastploy OS updates across the fleet: the version every Server moves to, why the fleet waits for the canary, and
 * each Compute's run with its Servers, one at a time.
 */
export default function FastployOsUpdates({ view }: { view: OperatorMaintenanceView }) {
    return (
        <ConsoleSection
            title="Fastploy OS updates"
            count={view.target ? <span className="mono">{view.target.version}</span> : ""}
            help={
                view.target && (
                    <HelpDot
                        tip="Every Server moves to this Fastploy OS version"
                        sub="The canary Compute goes first."
                    />
                )
            }
        >
            {!view.target && <p className="op-note">This release pins no Fastploy OS, so no Server updates.</p>}
            {view.fleetWaitingFor && <p className="op-note">{view.fleetWaitingFor}</p>}
            {view.runs.length ? (
                <div className="list-group">
                    <MoreRows
                        limit={8}
                        noun="runs"
                        rows={view.runs.map((run, index) => (
                            <RunRow key={run.id} run={run} open={index === 0 || run.state === "FAILED"} />
                        ))}
                    />
                </div>
            ) : (
                <EmptyState
                    size="sm"
                    icon={IconRefresh}
                    title="No updates yet"
                    description="Each Compute's run appears here when a release ships a newer Fastploy OS."
                />
            )}
        </ConsoleSection>
    );
}

function RunRow({ run, open }: { run: MaintenanceRunView; open: boolean }) {
    let canary: ReactNode = null;
    if (run.canary)
        canary = (
            <Tip tip="The canary Compute updates first" sub="The rest of the fleet follows when it is done">
                <span className="chip chip-warn">Canary</span>
            </Tip>
        );
    return (
        <details className="op-run" open={open}>
            <summary className="focus-visible:focus-ring-inset">
                <IconChevronRight aria-hidden />
                <span className="op-name" title={`Compute ${run.computeName}`}>
                    {run.computeName}
                </span>
                <span className="op-org" />
                <span className="op-ver">{run.bundleVersion}</span>
                <span className="op-st">
                    {canary}
                    <StateWord state={RUN_STATES[run.state]} />
                </span>
                <When at={run.createdAt} className="op-when" />
            </summary>
            {run.lastError && !run.steps.some((step) => step.error) && <div className="op-err">{run.lastError}</div>}
            <div className="op-run-steps">
                {run.steps.map((step) => (
                    <div key={step.id} className="op-run-step">
                        <span className="op-srv" title={`Server ${step.serverName}`}>
                            {step.serverName}
                        </span>
                        <span className="op-part">
                            {step.component ? maintenanceComponentLabels[step.component] : ""}
                        </span>
                        <span className="op-state">
                            <StateWord
                                state={
                                    run.state !== "RUNNING" && step.state === "PENDING"
                                        ? NOT_RUN
                                        : STEP_STATES[step.state]
                                }
                            />
                            {step.waitingFor && <span className="op-subline">{step.waitingFor}</span>}
                            {step.error && <span className="op-err">{step.error}</span>}
                        </span>
                    </div>
                ))}
            </div>
        </details>
    );
}
