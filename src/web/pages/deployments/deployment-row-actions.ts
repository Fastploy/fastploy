import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useDeployApp } from "@/web/lib/hooks/use-deploy-app";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { deploymentLogsHref } from "@/web/lib/utils/deployment-links.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { rollbackPrompt } from "@/web/pages/project/app/$appId/overview/deployments.utils";
import { useCancelDeployment } from "@/web/pages/project/app/$appId/use-cancel-deployment";
import type { DeploymentListRow } from "./deployment-row";

/** Copies a value and says so ("Commit SHA copied"); a browser that refuses the clipboard says that instead. */
export async function copyText(value: string, what: string) {
    try {
        await navigator.clipboard.writeText(value);
        toast.success(`${what} copied`);
    } catch {
        toast.error(`Couldn't copy the ${what.toLowerCase()}.`);
    }
}

/** A name as one shell word: as it is when it is plain, else in single quotes. */
const shellWord = (value: string) => (/^[\w.@/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`);

/** The CLI command that prints this Deployment's log, from any folder: it names the Project and Environment. */
export function cliLogsCommand(row: Pick<DeploymentListRow, "id" | "appName" | "projectName" | "environmentName">) {
    return [
        "fastploy logs",
        shellWord(row.appName),
        `--deployment-id ${row.id}`,
        `--project ${shellWord(row.projectName)}`,
        `--environment ${shellWord(row.environmentName)}`,
    ].join(" ");
}

/** Cancels a Deployment under way once someone confirms what that does. */
export function useStopDeployment() {
    const cancel = useCancelDeployment();
    return (row: DeploymentListRow) => cancel(row.appId, { deploymentId: row.id, status: row.status });
}

/** Deploys the App of its live Deployment again, as the App's own Redeploy does, then opens the new log. */
export function useRedeploy() {
    const deploy = useDeployApp();
    return (row: DeploymentListRow) =>
        deploy({
            id: row.appId,
            name: row.appName,
            projectId: row.projectId,
            projectName: row.projectName,
            environmentId: row.environmentId,
        });
}

/** Rolls back to a replaced Deployment once someone confirms what comes back, then opens the new Deployment's log. */
export function useRollBackTo() {
    const navigate = useNavigate();
    const { formatDateTime } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const rollBack = useApiMutation(appContracts.rollBackApp, { problems: "caller" });
    return async (row: DeploymentListRow) => {
        const prompt = rollbackPrompt(
            {
                image: row.image ?? undefined,
                gitCommit: row.gitCommitHash ?? undefined,
                gitCommitMessage: row.gitCommitMessage ?? undefined,
            },
            formatDateTime(row.createdAt),
        );
        if (!(await openDialog({ ...prompt, okButton: "Roll back" }))) return;
        const started = await Toast.fromMutation(
            () => rollBack.mutateAsync({ params: { appId: row.appId, deploymentId: row.id } }),
            (result) => result.message,
        );
        if (started) await navigate({ href: deploymentLogsHref({ ...row, deploymentId: started.deploymentId }) });
    };
}
