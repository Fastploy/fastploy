import type { App } from "@prisma/client";
import { useNavigate } from "@tanstack/react-router";
import { appContracts } from "@/shared/contracts/app";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";

/** Asks for a name, then creates the App (or renames it) and opens a new App's source setup. */
export function useCreateAppFlow(projectId: string, environmentId: string, existingItem?: Pick<App, "id" | "name">) {
    const navigate = useNavigate();
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const create = useApiMutation(appContracts.createApp, { problems: "caller" });
    const rename = useApiMutation(appContracts.renameApp, { problems: "caller" });

    return async () => {
        const name = await openInputDialog({
            title: existingItem ? "Rename App" : "New App",
            description: null,
            fieldName: "Name",
            okButton: existingItem ? "Rename" : "Create App",
            inputValue: existingItem?.name ?? "",
        });
        if (!name) {
            return;
        }
        if (existingItem) {
            await Toast.fromMutation(
                () => rename.mutateAsync({ params: { appId: existingItem.id }, body: { name } }),
                "App renamed",
            );
            return;
        }
        const created = await Toast.fromMutation(
            () => create.mutateAsync({ params: { projectId }, body: { name, environmentId } }),
            "App created",
        );
        if (created)
            await navigate({
                href: appPath({ projectId, environmentId, appId: created.id, tab: "settings" }),
                resetScroll: false,
            });
    };
}
