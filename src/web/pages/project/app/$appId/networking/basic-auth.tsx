import {
    IconPencilFilled as EditIcon,
    IconCirclePlusFilled as Plus,
    IconTrashFilled as TrashIcon,
} from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { useFileGuardedSave } from "../managed-by-file";
import { asActionResult } from "../use-app-setting-save";
import BasicAuthEditDialog from "./basic-auth-edit-dialog";

type Login = AppExtendedModel["appBasicAuths"][number];

/** The logins of password protection; fastploy.yaml's one reads its password from a secret. */
export default function BasicAuth({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const guarded = useFileGuardedSave(app.id);
    const removal = useApiMutation(appContracts.deleteAppBasicAuth, { problems: "caller" });

    const remove = async (login: Login) => {
        const confirm = await openDialog({
            title: `Remove ${login.username}?`,
            description: "This login stops working at once.",
            okButton: "Remove login",
        });
        if (confirm)
            await guarded(["protection"], () =>
                Toast.fromAction(
                    () =>
                        asActionResult(() => removal.mutateAsync({ params: { appId: app.id, basicAuthId: login.id } })),
                    "Login removed",
                ),
            );
    };

    return (
        <div className="space-y-3">
            {app.appBasicAuths.length > 0 ? (
                <ListRowGroup>
                    {app.appBasicAuths.map((login) => (
                        <ListRow key={login.id}>
                            <span className="min-w-0 truncate font-mono text-copy-13">{login.username}</span>
                            {/* Passwords stay on the server; editing sets a new one. */}
                            <span className="truncate font-mono text-copy-13 text-muted-foreground">
                                {login.passwordVariable ? `From ${login.passwordVariable}` : "••••••••"}
                            </span>
                            {!readonly && (
                                <span className="ml-auto flex shrink-0 gap-1">
                                    <BasicAuthEditDialog app={app} basicAuth={login}>
                                        <Button variant="ghost" size="icon" aria-label={`Edit ${login.username}`}>
                                            <EditIcon />
                                        </Button>
                                    </BasicAuthEditDialog>
                                    {/* A button, not a submit: the list sits inside the Protection form. */}
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon"
                                        aria-label={`Remove ${login.username}`}
                                        onClick={Actions.handler(() => remove(login))}
                                    >
                                        <TrashIcon />
                                    </Button>
                                </span>
                            )}
                        </ListRow>
                    ))}
                </ListRowGroup>
            ) : (
                <p className="text-copy-13 text-muted-foreground">No logins yet. Nobody gets in until you add one.</p>
            )}
            {!readonly && (
                <BasicAuthEditDialog app={app}>
                    <Button variant="outline" size="sm">
                        <Plus /> Add login
                    </Button>
                </BasicAuthEditDialog>
            )}
        </div>
    );
}
