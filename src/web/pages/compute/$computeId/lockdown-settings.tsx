import { IconCircleCheckFilled, IconKeyFilled, IconRefresh, IconServerFilled } from "@tabler/icons-react";
import { useState } from "react";
import { securityContracts } from "@/shared/contracts/app/security";
import type { ComputeLockdownView, Lockdown, ServerLockdownStatus } from "@/shared/model/compute-lockdown.model";
import type { ComputeSecurityView } from "@/shared/model/server-security.model";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { StatusWord } from "@/web/components/custom/status-word";
import type { WordTone } from "@/web/components/custom/status-word.utils";
import { UnsavedChangesFooter } from "@/web/components/custom/unsaved-changes-footer";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { SecuritySection } from "./security-layout";
import { sshSummary } from "./security-overview.utils";
import { useComputeSecurity, useSecurityChange } from "./security-queries";

const WATCH_MS = 2 * 60_000;

const lockdownOptions: { value: Lockdown; title: string; description: string }[] = [
    { value: "OFF", title: "Off", description: "Servers keep their own settings." },
    { value: "STANDARD", title: "Standard", description: "Firewall on, SSH keys only, safe network defaults." },
    { value: "STRICT", title: "Strict", description: "Standard, plus SSH off." },
];

const statusBadges: Record<ServerLockdownStatus["status"], { label: string; tone: WordTone }> = {
    APPLIED: { label: "Applied", tone: "ok" },
    APPLYING: { label: "Applying", tone: "warn" },
    FAILED: { label: "Failed", tone: "danger" },
    UPDATE_AGENT: { label: "Waiting for Fastploy OS update", tone: "off" },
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
        <SecuritySection
            id="lockdown"
            title="Lockdown"
            actions={
                view.servers.length > 0 && (
                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={Actions.handler(async () => {
                            await reapply.run({ params: { computeId } }, "Lockdown re-applied");
                            watch();
                        })}
                    >
                        <IconRefresh />
                        Re-apply
                    </Button>
                )
            }
        >
            <div className="cp-lock-pick">
                <SegmentedControl
                    aria-label="Lockdown"
                    value={selected}
                    onValueChange={(value) =>
                        setSelected(lockdownOptions.find((option) => option.value === value)?.value ?? view.lockdown)
                    }
                >
                    {lockdownOptions.map((option) => (
                        <SegmentedControlItem key={option.value} value={option.value}>
                            {option.title}
                        </SegmentedControlItem>
                    ))}
                </SegmentedControl>
                <span className="cp-lock-say">
                    {lockdownOptions.find((option) => option.value === selected)?.description}
                    {selected === "STANDARD" && <span className="chip chip-plain">Recommended</span>}
                    <HelpHint label="About lockdown">
                        Hardening for every Server's operating system. Strict also turns SSH off, so reach the Servers
                        another way, like Tailscale.
                    </HelpHint>
                </span>
            </div>
            <LockdownLines servers={view.servers} ssh={ssh} />
            <UnsavedChangesFooter dirty={selected !== view.lockdown} onDiscard={() => setSelected(view.lockdown)}>
                <Button disabled={pending} onClick={Actions.handler(save)}>
                    Save
                </Button>
            </UnsavedChangesFooter>
        </SecuritySection>
    );
}

/** How the Servers applied the lockdown: one line for those that did, one for each that did not. */
function LockdownLines({ servers, ssh }: { servers: ServerLockdownStatus[]; ssh: string | undefined }) {
    const applied = servers.filter((server) => server.status === "APPLIED");
    const others = servers.filter((server) => server.status !== "APPLIED");
    const latest = applied
        .map((server) => server.at)
        .filter((at): at is string => at !== null)
        .sort()
        .at(-1);
    if (servers.length === 0 && !ssh) return null;
    return (
        <div className="cp-quiet-lines">
            {applied.length > 0 && (
                <div>
                    <IconCircleCheckFilled aria-hidden="true" />
                    <span>
                        <StatusWord tone="ok">{statusBadges.APPLIED.label}</StatusWord> on{" "}
                        {others.length === 0 ? "every Server" : applied.map((server) => server.name).join(", ")}
                        {latest && (
                            <>
                                {" · "}
                                <RelativeTime at={latest} />
                            </>
                        )}
                    </span>
                </div>
            )}
            {others.map((server) => (
                <div key={server.nodeId}>
                    <IconServerFilled aria-hidden="true" />
                    <span className="mono">{server.name}</span>
                    <StatusWord tone={statusBadges[server.status].tone}>{statusBadges[server.status].label}</StatusWord>
                    {server.error && <span className="text-danger-text">{server.error}</span>}
                </div>
            ))}
            {servers
                .filter((server) => server.sshPasswordKept)
                .map((server) => (
                    <div key={`${server.nodeId}-ssh`}>
                        <IconKeyFilled aria-hidden="true" />
                        <span>
                            <span className="mono">{server.name}</span>: SSH still accepts passwords: no account has an
                            SSH key yet.
                        </span>
                    </div>
                ))}
            {ssh && (
                <div>
                    <IconKeyFilled aria-hidden="true" />
                    <span>{ssh}</span>
                </div>
            )}
        </div>
    );
}
