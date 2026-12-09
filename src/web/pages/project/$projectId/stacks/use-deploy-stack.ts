import { appContracts } from "@/shared/contracts/app";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Toast } from "@/web/lib/utils/toast.utils";

/** Deploys a Compose Stack's Apps together, from the canvas frame's Deploy Stack or the import toast's Deploy. */
export function useDeployStack() {
    const deploy = useApiMutation(appContracts.deployStack, { problems: "caller" });
    return (stackId: string) =>
        Toast.fromMutation(() => deploy.mutateAsync({ params: { stackId } }), "Deployment started");
}
