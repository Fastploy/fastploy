import { createApiClient } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { Toast } from "@/web/lib/utils/toast.utils";

/**
 * "Deploy now" on a settings card's saved toast: saving and deploying stay one click apart. The App's live status
 * shows the Deployment, so nothing is read again here.
 */
export function deployNowAction(appId: string) {
    return {
        label: "Deploy now",
        onClick: () =>
            void Toast.fromMutation(
                () => createApiClient({ origin: "" }).call(appContracts.deployApp, { params: { appId }, body: {} }),
                "Successfully started deployment.",
                "Deploying…",
            ),
    };
}
