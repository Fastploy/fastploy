import type { ComputeDecommissionStateModel, ComputeRemovalContext } from "@/shared/model/compute-management.model";
import { ConfirmByName } from "@/web/components/custom/confirm-by-name";
import { CopyButton } from "@/web/components/custom/copy-button";
import { Button } from "@/web/components/ui/button";
import { Checkbox } from "@/web/components/ui/checkbox";
import { Input } from "@/web/components/ui/input";
import { Progress } from "@/web/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Actions } from "@/web/lib/utils/actions.utils";

export type ComputeRemovalDraft = { mode: "UNINSTALL" | "FORGET"; eraseData: boolean; confirmation: string };
const CLEANUP_COMMAND = "sudo /usr/local/bin/fastploy-agent uninstall";

export function ComputeRemovalOptions({
    computeId,
    computeName,
    value,
    kind = "MANAGED",
    onChange,
}: {
    computeId: string;
    computeName: string;
    value: ComputeRemovalDraft;
    kind?: ComputeRemovalContext["kind"];
    onChange: (patch: Partial<ComputeRemovalDraft>) => void;
}) {
    return (
        <div className="space-y-4">
            {kind === "MANAGED" && (
                <RemovalModeField computeId={computeId} mode={value.mode} onChange={(mode) => onChange({ mode })} />
            )}
            {(kind !== "MANAGED" || value.mode === "FORGET") && <ManualCleanupInstructions />}
            {kind === "MANAGED" && value.mode === "UNINSTALL" && (
                <EraseDataField
                    id={`erase-compute-data-${computeId}`}
                    from="every Server"
                    checked={value.eraseData}
                    onChange={(eraseData) => onChange({ eraseData })}
                />
            )}
            <ConfirmByName
                id={`remove-${computeId}`}
                name={computeName}
                value={value.confirmation}
                onChange={(confirmation) => onChange({ confirmation })}
            />
        </div>
    );
}

function RemovalModeField({
    computeId,
    mode,
    onChange,
}: {
    computeId: string;
    mode: ComputeRemovalDraft["mode"];
    onChange: (mode: ComputeRemovalDraft["mode"]) => void;
}) {
    return (
        <div className="space-y-2">
            <label className="text-label-14 text-foreground" htmlFor={`remove-mode-${computeId}`}>
                What happens to the Servers
            </label>
            <Select
                value={mode}
                onValueChange={(value) => {
                    if (value === "UNINSTALL" || value === "FORGET") onChange(value);
                }}
            >
                <SelectTrigger id={`remove-mode-${computeId}`}>
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="UNINSTALL">Uninstall Fastploy (recommended)</SelectItem>
                    <SelectItem value="FORGET">Leave them as they are</SelectItem>
                </SelectContent>
            </Select>
            <p className="text-copy-13 text-muted-foreground">
                {mode === "UNINSTALL"
                    ? "Fastploy uninstalls itself from every Server."
                    : "Fastploy loses access. Software stays on the Servers."}
            </p>
        </div>
    );
}

/** Unticked, a removal leaves the file that holds every Volume on the Server's disk. */
export function EraseDataField({
    id,
    from,
    checked,
    onChange,
}: {
    id: string;
    from: "this Server" | "every Server";
    checked: boolean;
    onChange: (erase: boolean) => void;
}) {
    return (
        <label htmlFor={id} className="flex items-start gap-3 text-copy-14">
            <Checkbox
                id={id}
                checked={checked}
                onCheckedChange={(value) => onChange(value === true)}
                className="mt-1"
            />
            <span>Also erase the Volumes' data from {from}. Otherwise it stays on the disk.</span>
        </label>
    );
}

/** Every removal that leaves Servers untouched, including a setup that stopped partway, shows how to clean them. */
function ManualCleanupInstructions() {
    return (
        <div className="space-y-2">
            <p className="text-copy-13 text-muted-foreground">To remove the software, run this on each Server:</p>
            <CleanupCommand />
        </div>
    );
}

export const CleanupCommand = () => <CommandLine command={CLEANUP_COMMAND} label="cleanup command" />;

/** A command to run on a Server. */
export function CommandLine({ command, label }: { command: string; label: string }) {
    return (
        <div className="flex items-start gap-2 rounded bg-console p-2">
            <code className="min-w-0 flex-1 break-all font-mono text-xs text-card-foreground">{command}</code>
            <CopyButton value={command} label={label} className="-my-1" />
        </div>
    );
}

export function ComputeCleanupProgress({
    progress,
    computeName,
    confirmation,
    onConfirmationChange,
    retry,
    forceForget,
}: {
    progress: ComputeDecommissionStateModel;
    computeName: string;
    confirmation: string;
    onConfirmationChange: (value: string) => void;
    retry: () => Promise<void>;
    forceForget: () => Promise<void>;
}) {
    const stuck = progress.failedNodes > 0 || progress.nodes.some((node) => node.silent);
    return (
        <div className="space-y-3">
            <div className="flex justify-between text-copy-14">
                <span>Servers uninstalled</span>
                <span className="font-mono tabular-nums">
                    {progress.cleanedNodes}/{progress.totalNodes}
                </span>
            </div>
            <Progress value={progress.totalNodes === 0 ? 10 : (progress.cleanedNodes / progress.totalNodes) * 100} />
            {progress.failedNodes > 0 && <FailedCleanupNodes progress={progress} retry={retry} />}
            <SilentServers progress={progress} />
            {stuck && <CleanupCommand />}
            <p className="text-copy-13 text-muted-foreground">You can close this. Cleanup continues.</p>
            {(progress.failedNodes > 0 || progress.pendingNodes > 0) && (
                <ForceForgetCompute
                    computeName={computeName}
                    confirmation={confirmation}
                    onChange={onConfirmationChange}
                    onForget={forceForget}
                />
            )}
        </div>
    );
}

/** Servers that are not answering: cleanup cannot start on them by itself. */
function SilentServers({ progress }: { progress: ComputeDecommissionStateModel }) {
    const silent = progress.nodes.filter((node) => node.silent);
    if (silent.length === 0) return null;
    return (
        <p role="alert" className="text-copy-13 text-warning">
            {silent.map(({ name }) => name).join(", ")} {silent.length === 1 ? "isn't" : "aren't"} answering. Run the
            cleanup command on {silent.length === 1 ? "it" : "them"}, or forget the remaining Servers.
        </p>
    );
}

function FailedCleanupNodes({
    progress,
    retry,
}: {
    progress: ComputeDecommissionStateModel;
    retry: () => Promise<void>;
}) {
    return (
        <div className="space-y-2">
            <p className="text-label-14 text-danger">
                Cleanup failed on {progress.failedNodes} Server{progress.failedNodes === 1 ? "" : "s"}
            </p>
            {progress.nodes
                .filter(({ status }) => status === "ERROR")
                .map((node) => (
                    <p key={node.name} className="text-copy-13 text-muted-foreground">
                        <span className="font-mono text-foreground">{node.name}</span>
                        {node.lastError ? ` — ${node.lastError}` : ""}
                    </p>
                ))}
            <Button type="button" variant="outline" size="sm" onClick={Actions.handler(retry)}>
                Retry cleanup
            </Button>
        </div>
    );
}

function ForceForgetCompute({
    computeName,
    confirmation,
    onChange,
    onForget,
}: {
    computeName: string;
    confirmation: string;
    onChange: (value: string) => void;
    onForget: () => Promise<void>;
}) {
    return (
        <div className="space-y-2 border-t pt-3">
            <p className="text-copy-13 text-muted-foreground">
                Stuck? Forget the remaining Servers. Their software stays until you run the cleanup command.
            </p>
            <Input
                aria-label={`Enter ${computeName} to forget remaining Servers`}
                placeholder={`Enter ${computeName}`}
                value={confirmation}
                onChange={(event) => onChange(event.target.value)}
            />
            <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={confirmation !== computeName}
                onClick={Actions.handler(onForget)}
            >
                Forget remaining Servers
            </Button>
        </div>
    );
}
