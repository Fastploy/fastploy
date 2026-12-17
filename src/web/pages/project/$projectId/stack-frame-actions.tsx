import { IconDotsFilled as MoreHorizontal, IconTrashFilled as Trash } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { useDeployStack } from "./stacks/use-deploy-stack";

/**
 * An imported Stack has no page of its own, so its frame on the canvas deploys its Apps together and
 * deletes the Stack with them. The server checks who may delete.
 */
export function StackFrameActions({ stack }: { stack: { stackId: string; name: string; appCount: number } }) {
    const deploy = useDeployStack();
    const deletion = useApiMutation(appContracts.deleteStack, { problems: "caller" });
    const openInputDialog = useInputDialog((state) => state.openInputDialog);

    const remove = async () => {
        const apps = `${stack.appCount} ${stack.appCount === 1 ? "App" : "Apps"}`;
        const confirmation = await openInputDialog({
            title: `Delete ${stack.name}?`,
            description: `Deletes ${apps} and their data. This can't be undone.`,
            fieldName: `Enter ${stack.name} to confirm`,
            placeholder: stack.name,
            confirmationValue: stack.name,
            okButton: `Delete ${apps}`,
            destructive: true,
        });
        if (confirmation !== stack.name) return;
        await Toast.fromMutation(
            () =>
                deletion.mutateAsync({ params: { stackId: stack.stackId }, query: { confirmationName: confirmation } }),
            "Deletion started",
            `Deleting ${stack.name}…`,
        );
    };

    return (
        <>
            <button
                type="button"
                className="text-muted-foreground hover:text-foreground"
                onClick={() => void deploy(stack.stackId)}
            >
                Deploy Stack
            </button>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <button
                        type="button"
                        aria-label={`More actions for ${stack.name}`}
                        className="text-muted-foreground hover:text-foreground"
                    >
                        <MoreHorizontal className="size-4" />
                    </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    <DropdownMenuItem tone="destructive" onClick={() => void remove()}>
                        <Trash /> Delete Stack
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </>
    );
}
