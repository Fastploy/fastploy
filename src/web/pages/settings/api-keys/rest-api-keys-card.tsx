import { IconTrash as TrashIcon } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { RestApiKeyMetadata } from "@/shared/model/rest-api-key.model";
import { CopyButton } from "@/web/components/custom/copy-button";
import EmptyState from "@/web/components/custom/empty-state";
import { LearnMore } from "@/web/components/custom/learn-more";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useDialogContext } from "@/web/lib/states/dialog-context";
import { useDialog, useInputDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { CreateApiKeyDialog, type KeyProject } from "./create-api-key-dialog";
import { keySummary } from "./rest-api-keys.utils";

/** When the key was last used; the User-Agent, such as fastploy-cli/0.18.0 (claude-code), sits in its tooltip. */
function LastUsed({ apiKey }: { apiKey: RestApiKeyMetadata }) {
    if (!apiKey.lastUsedAt) return <>Never used</>;
    // Only the words open the User-Agent's tooltip; the time keeps its own full-time title.
    const words = apiKey.lastUserAgent ? (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="cursor-default underline decoration-dotted underline-offset-4">Last used</span>
            </TooltipTrigger>
            <TooltipContent>{apiKey.lastUserAgent}</TooltipContent>
        </Tooltip>
    ) : (
        "Last used"
    );
    return (
        <>
            {words} <RelativeTime at={apiKey.lastUsedAt} />
        </>
    );
}

function OneTimeApiKeyDialog({ rawApiKey }: { rawApiKey: string }) {
    const { closeDialog } = useDialogContext();

    return (
        <>
            <DialogHeader>
                <DialogTitle>Copy your API key</DialogTitle>
                <DialogDescription>You won't see it again.</DialogDescription>
            </DialogHeader>
            <DialogBody>
                <div className="flex items-center gap-2 rounded-lg border bg-console p-3">
                    <code className="min-w-0 flex-1 break-all font-mono text-xs leading-relaxed">{rawApiKey}</code>
                    <CopyButton value={rawApiKey} label="API key" />
                </div>
            </DialogBody>
            <DialogFooter>
                <Button onClick={() => closeDialog(true)}>Close</Button>
            </DialogFooter>
        </>
    );
}

export default function RestApiKeysCard({
    apiKeys,
    projects,
}: {
    apiKeys: RestApiKeyMetadata[];
    projects: KeyProject[];
}) {
    const { formatDate } = useDateFormat();
    const openDialog = useDialog((state) => state.openDialog);
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const deleteKey = useApiMutation(appContracts.deleteApiKey, { problems: "caller" });
    const paged = usePagedItems(apiKeys);

    const handleOpenCreateDialog = async () => {
        await openDialog(
            <CreateApiKeyDialog
                projects={projects}
                onCreated={Actions.handler(async (rawApiKey) => {
                    await openDialog(<OneTimeApiKeyDialog rawApiKey={rawApiKey} />, { maxWidth: "640px" });
                })}
            />,
            { maxWidth: "480px" },
        );
    };

    const handleDelete = async (key: RestApiKeyMetadata) => {
        const confirmation = await openInputDialog({
            title: `Delete ${key.name}?`,
            description: "Anything using this key stops working right away.",
            fieldName: "Key name",
            confirmationValue: key.name,
            placeholder: key.name,
            destructive: true,
            okButton: "Delete key",
        });
        if (!confirmation) return;
        await Toast.fromMutation(
            () => deleteKey.mutateAsync({ params: { keyId: key.id }, query: { confirmationName: confirmation } }),
            "API key deleted",
            "Deleting…",
        );
    };

    return (
        <Card>
            <CardHeader
                actions={
                    <Button size="sm" onClick={Actions.handler(handleOpenCreateDialog)}>
                        Create API key
                    </Button>
                }
            >
                <CardTitle>Your keys</CardTitle>
                <CardDescription>
                    For the CLI, CI and scripts. <LearnMore href="/docs/api" />
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
                {apiKeys.length === 0 ? (
                    <EmptyState size="sm" title="No API keys yet" />
                ) : (
                    <ListRowGroup>
                        {paged.items.map((key) => (
                            <ListRow key={key.id} density="comfortable">
                                <div className="min-w-0 flex-1">
                                    <p className="truncate text-label-14">{key.name}</p>
                                    <p className="truncate text-copy-13 text-muted-foreground">{keySummary(key)}</p>
                                    <p className="text-copy-13 text-muted-foreground">
                                        <LastUsed apiKey={key} /> · Created <RelativeTime at={key.createdAt} />
                                        {key.expiresAt ? ` · Expires ${formatDate(key.expiresAt)}` : ""}
                                    </p>
                                </div>
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    className="text-danger hover:text-danger"
                                    onClick={Actions.handler(() => handleDelete(key))}
                                    aria-label={`Delete API key ${key.name}`}
                                >
                                    <TrashIcon />
                                </Button>
                            </ListRow>
                        ))}
                    </ListRowGroup>
                )}
                {paged.pager}
            </CardContent>
        </Card>
    );
}
