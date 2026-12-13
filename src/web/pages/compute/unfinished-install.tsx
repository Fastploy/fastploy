import type { ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { CommandLine } from "./compute-removal-content";
import { installStepLabels } from "./server-install-steps";

/** Goes through the install's steps again with the choices the install was started with, and needs no setup code. */
const REPAIR_COMMAND = "sudo /usr/local/bin/fastploy-agent repair";

/** What an unfinished install stopped at or works on, why, and how to go on. */
export function UnfinishedInstall({ install }: { install: ServerInstallState }) {
    const { state, step, detail, reportedAt } = install;
    const failed = state === "FAILED";
    return (
        <div className="space-y-2 text-copy-13 text-muted-foreground">
            <p>
                {failed ? "Failed step" : "Last step"}:{" "}
                <span className="text-foreground">{installStepLabels[step]}</span>
                {reportedAt && (
                    <>
                        {" "}
                        · Reported <RelativeTime at={reportedAt} />
                    </>
                )}
            </p>
            {detail && (
                <p className={failed ? "whitespace-pre-line break-words text-danger" : "break-words"}>{detail}</p>
            )}
            {state !== "INSTALLING" && (
                <>
                    <p>
                        {failed ? "Fix the cause, then run" : "Run"} this on the Server to continue the install, or
                        remove the Server.
                    </p>
                    <CommandLine command={REPAIR_COMMAND} label="install command" />
                </>
            )}
        </div>
    );
}
