import { IconAlertTriangleFilled } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { enumLabel } from "@/shared/utils/enum-label.utils";

/** A page-level notice (the design's `.con-notice`): one line and, at most, one action. */
export function ConsoleNotice({ children, action }: { children: ReactNode; action?: ReactNode }) {
    return (
        <div className="op-notice" role="status">
            <IconAlertTriangleFilled aria-hidden />
            <span>{children}</span>
            {action}
        </div>
    );
}

/** Actions whose console button has a name: the log uses the same words. */
const AUDIT_ACTION_LABELS: Record<string, string> = {
    "user.suspend": "Suspend account",
    "user.restore": "Restore account",
    "organization.suspend": "Suspend Organization",
    "organization.resume": "Resume Organization",
    "operator.step_up": "Confirm identity with 2FA",
    "operator.step_up.consume": "Use 2FA confirmation",
    "platform.settings.setOpenApiSpecEnabled": "Change the OpenAPI description",
    "platform.settings.cleanupOldTmpFiles": "Clean temporary files",
    "platform.settings.deleteOldAppLogs": "Delete old App logs",
    "platform.settings.updateRegistry": "Restart image storage",
    "platform.settings.purgeRegistryImages": "Delete all stored images",
};

/** A sensitive action is audited when asked for and again when it ends. */
const AUDIT_STAGES: Record<string, string> = { requested: "requested", completed: "completed", failed: "failed" };

/**
 * Audit actions are stored as dotted codes ("platform.settings.setOpenApiSpecEnabled.completed"). Show
 * the words, keep the code one hover away for operators who search by it.
 */
export function AuditAction({ action }: { action: string }) {
    const parts = action.split(".");
    const stage = AUDIT_STAGES[parts.at(-1) ?? ""];
    const base = stage ? parts.slice(0, -1).join(".") : action;
    const label = AUDIT_ACTION_LABELS[base];
    // "settings" only groups codes ("platform.settings.runSystemBackupNow"); it is not part of the words.
    const [scope, ...rest] = base
        .split(".")
        .filter((part, index, parts) => !(part === "settings" && index < parts.length - 1));
    return (
        <span title={action} className="truncate">
            {!label && rest.length > 0 && <span className="op-scope">{enumLabel(scope)} · </span>}
            {label ?? sentence(rest.length ? rest : [scope])}
            {stage && <span className="op-stage"> ({stage})</span>}
        </span>
    );
}

function sentence(codes: string[]) {
    const words = codes
        .join(" ")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replaceAll(/[_-]/g, " ")
        .toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
}
