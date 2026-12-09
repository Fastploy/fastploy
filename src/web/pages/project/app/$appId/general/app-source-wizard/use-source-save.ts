import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import type { AppVariablesFormModel } from "@/shared/model/env-edit.model";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useProjectRoute } from "@/web/lib/hooks/use-project-route";
import { useDialogContext } from "@/web/lib/states/dialog-context";
import { deploymentLogsHref } from "@/web/lib/utils/deployment-links.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

/**
 * Saves the source (and the wizard's variables, when given), then optionally deploys and opens the
 * new Deployment's log, so the user watches the build they just started.
 */
export function useSourceSave({
    appId,
    source,
    variables,
}: {
    appId: string;
    source: AppSourceInfoInputModel;
    variables?: AppVariablesFormModel;
}) {
    const navigate = useNavigate();
    // The wizard opens on the App's own route, which names where it lives.
    const { projectId = "", environmentId = "" } = useProjectRoute();
    const { closeDialog } = useDialogContext();
    const sourceChange = useApiMutation(appContracts.saveAppSource, { problems: "caller" });
    const variablesChange = useApiMutation(appContracts.saveAppVariables, { problems: "caller" });
    const deployment = useApiMutation(appContracts.deployApp, { problems: "caller" });
    const [pendingSaveAction, setPendingSaveAction] = useState<"save" | "deploy" | null>(null);
    const params = { appId };
    const save = async (deployAfterSave: boolean) => {
        if (pendingSaveAction) return;
        setPendingSaveAction(deployAfterSave ? "deploy" : "save");
        try {
            const saved = await Toast.fromMutation(
                () => sourceChange.mutateAsync({ params, body: source }).then(() => true),
                "Source saved",
                "Saving source…",
            );
            if (!saved) return;
            if (variables) {
                const savedVariables = await Toast.fromMutation(
                    () => variablesChange.mutateAsync({ params, body: variables }),
                    "Variables saved",
                );
                if (!savedVariables) return;
            }
            let deploymentId: string | undefined;
            if (deployAfterSave) {
                deploymentId = crypto.randomUUID();
                const deployed = await Toast.fromMutation(
                    () => deployment.mutateAsync({ params, body: { forceBuild: true, deploymentId } }),
                    "Deployment started",
                    "Starting deployment…",
                );
                if (!deployed) return;
            }
            closeDialog(true);
            if (deploymentId)
                await navigate({ href: deploymentLogsHref({ projectId, environmentId, appId, deploymentId }) });
        } finally {
            setPendingSaveAction(null);
        }
    };
    return { pendingSaveAction, save };
}
