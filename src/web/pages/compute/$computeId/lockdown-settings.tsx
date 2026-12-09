import { useState } from "react";
import { securityContracts } from "@/shared/contracts/app/security";
import { formatRelativeTime } from "@/shared/format/date";
import type { ComputeLockdownView, Lockdown, ServerLockdownStatus } from "@/shared/model/compute-lockdown.model";
import type { ComputeSecurityView } from "@/shared/model/server-security.model";
import { UnsavedChangesFooter } from "@/web/components/custom/unsaved-changes-footer";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent } from "@/web/components/ui/card";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { sshSummary } from "./security-overview.utils";
import { useComputeSecurity, useSecurityChange } from "./security-queries";

const WATCH_MS = 2 * 60_000;

const lockdownOptions: { value: Lockdown; title: string; description: string }[] = [
    {
        value: "STANDARD",
        title: "Standard",
        description: "Firewall on, SSH keys only, safe network defaults.",
    },
    {
        value: "STRICT",
        title: "Strict",
        description: "Standard, plus SSH off.",
    },
    {
        value: "OFF",
        title: "Off",
        description: "Servers keep their own settings.",
    },
];

const statusBadges: Record<
    ServerLockdownStatus["status"],
    { label: string; tone: "success" | "neutral" | "destructive" }
> = {
    APPLIED: { label: "Applied", tone: "success" },
    APPLYING: { label: "Applying", tone: "neutral" },
    FAILED: { label: "Failed", tone: "destructive" },
    UPDATE_AGENT: { label: "Waiting for Fastploy OS update", tone: "neutral" },
};

export default function LockdownSettings({
    computeId,
    view,
    reported,
}: {
    computeId: string;
    view: ComputeLockdownView;
    /** The Servers' security reports, which say what SSH actually does. */
    reported: ComputeSecurityView["servers"];
}) {
    const ssh = sshSummary(reported);
    const confirm = useConfirmDialog((state) => state.openConfirmDialog);
    const [selected, setSelected] = useState<Lockdown>(view.lockdown);
    const [watchUntil, setWatchUntil] = useState(0);
    // After a change, the Security reads come again every few seconds for two minutes, so each Server's result
    // appears; a Server that never answers does not keep the page reading.
    useComputeSecurity(
        computeId,
        (data) => data.lockdown.servers.some((server) => server.status === "APPLYING") && Date.now() <= watchUntil,
    );
    const saveLockdown = useSecurityChange(securityContracts.saveLockdown);
    const reapply = useSecurityChange(securityContracts.reapplyLockdown);
    const pending = saveLockdown.pending || reapply.pending;
    const watch = () => setWatchUntil(Date.now() + WATCH_MS);

    const save = async () => {
        if (selected === "STRICT") {
            const confirmed = await confirm({
                title: "Turn off SSH on every Server?",
                description: "Make sure you can reach them another way, like Tailscale.",
                okButton: "Choose Strict",
            });
            if (!confirmed) return;
        }
        await saveLockdown.run({ params: { computeId }, body: { lockdown: selected } }, "Lockdown saved");
        watch();
    };

    return (
        <Card>
            <CardContent className="space-y-6">
                <fieldset className="grid gap-3 lg:grid-cols-3">
                    <legend className="sr-only">Lockdown</legend>
                    {lockdownOptions.map((option) => (
                        <label
                            key={option.value}
                            className={cn(
                                "cursor-pointer rounded-lg border p-4 transition-colors duration-fast hover:bg-surface-hover has-[:focus-visible]:shadow-ring-hover",
                                selected === option.value &&
                                    "border-foreground/40 bg-surface-hover shadow-ring-selected",
                            )}
                        >
                            <input
                                type="radio"
                                name="lockdown"
                                value={option.value}
                                checked={selected === option.value}
                                onChange={() => setSelected(option.value)}
                                className="sr-only"
                            />
                            <span className="flex items-center gap-2 text-label-14 text-foreground">
                                {option.title}
                                {option.value === "STANDARD" && <StatusBadge size="sm">Recommended</StatusBadge>}
                            </span>
                            <span className="mt-2 block text-copy-13 text-muted-foreground">{option.description}</span>
                        </label>
                    ))}
                </fieldset>
                {view.servers.length > 0 && (
                    <div className="space-y-3">
                        <div className="flex items-center justify-between gap-3">
                            <p className="text-label-13 text-foreground">Servers</p>
                            <Button
                                variant="outline"
                                size="sm"
                                disabled={pending}
                                onClick={Actions.handler(async () => {
                                    await reapply.run({ params: { computeId } }, "Lockdown re-applied");
                                    watch();
                                })}
                            >
                                Re-apply
                            </Button>
                        </div>
                        {ssh && <p className="text-copy-13 text-muted-foreground">{ssh}</p>}
                        <ListRowGroup>
                            {view.servers.map((server) => (
                                <ServerStatusRow key={server.nodeId} server={server} />
                            ))}
                        </ListRowGroup>
                    </div>
                )}
            </CardContent>
            <UnsavedChangesFooter dirty={selected !== view.lockdown} onDiscard={() => setSelected(view.lockdown)}>
                <Button disabled={pending} onClick={Actions.handler(save)}>
                    Save
                </Button>
            </UnsavedChangesFooter>
        </Card>
    );
}

function ServerStatusRow({ server }: { server: ServerLockdownStatus }) {
    const { formatDateTime } = useDateFormat();
    const badge = statusBadges[server.status];
    return (
        <ListRow density="comfortable" className="items-start">
            <div className="min-w-0 flex-1 space-y-1">
                <p className="truncate font-mono text-copy-13 text-foreground">{server.name}</p>
                {server.error && <p className="text-copy-13 text-danger">{server.error}</p>}
                {server.sshPasswordKept && (
                    <p className="text-copy-13 text-muted-foreground">
                        SSH still accepts passwords: no account has an SSH key yet.
                    </p>
                )}
            </div>
            {server.appliedAt && server.status !== "APPLYING" && (
                <span className="text-copy-13 text-muted-foreground" title={formatDateTime(server.appliedAt)}>
                    {formatRelativeTime(server.appliedAt)}
                </span>
            )}
            <StatusBadge tone={badge.tone} busy={server.status === "APPLYING"}>
                {badge.label}
            </StatusBadge>
        </ListRow>
    );
}
