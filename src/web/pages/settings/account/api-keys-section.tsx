import {
    IconKey as KeyIcon,
    IconCirclePlusFilled as PlusIcon,
    IconRocket as RocketIcon,
    IconTerminal2 as TerminalIcon,
    IconTrash as TrashIcon,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { RestApiKeyMetadata } from "@/shared/model/rest-api-key.model";
import EmptyState from "@/web/components/custom/empty-state";
import { LearnMore } from "@/web/components/custom/learn-more";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { SetSection } from "../settings-parts";
import { keyExpiresSoon, keySummary } from "./api-keys.utils";
import { CreateApiKeyDialog, type KeyProject } from "./create-api-key-dialog";

/** When the key was last used; the User-Agent, such as fastploy-cli/0.18.0 (claude-code), shows on hover. */
function LastUsed({ apiKey }: { apiKey: RestApiKeyMetadata }) {
    if (!apiKey.lastUsedAt) return <span className="text-ink-3">Never</span>;
    if (!apiKey.lastUserAgent) return <RelativeTime at={apiKey.lastUsedAt} short />;
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    aria-label={`Last used by ${apiKey.lastUserAgent}`}
                    className="cursor-default underline decoration-dotted underline-offset-4 focus-visible:focus-ring"
                >
                    <RelativeTime at={apiKey.lastUsedAt} short />
                </button>
            </TooltipTrigger>
            <TooltipContent>{apiKey.lastUserAgent}</TooltipContent>
        </Tooltip>
    );
}

/**
 * The person's API keys in the active Organization, made here or by `fastploy login`: what each may do, when it was
 * last used and when it expires; a new one, and deleting one by its name.
 */
export default function ApiKeysSection({
    apiKeys,
    projects,
}: {
    apiKeys: RestApiKeyMetadata[];
    projects: KeyProject[];
}) {
    const { formatDate } = useDateFormat();
    const [creating, setCreating] = useState(false);
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const deleteKey = useApiMutation(appContracts.deleteApiKey, { problems: "caller" });
    const paged = usePagedItems(apiKeys);

    const handleDelete = async (key: RestApiKeyMetadata) => {
        const confirmation = await openInputDialog({
            title: `Delete ${key.name}?`,
            description: "Anything using this key stops working right away.",
            fieldName: `Type ${key.name} to confirm`,
            confirmationValue: key.name,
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
        <SetSection
            id="api-keys"
            title={
                <>
                    API keys
                    <HelpHint label="How to use an API key">
                        Set FASTPLOY_TOKEN to use one. fastploy login makes one for the CLI.
                    </HelpHint>
                </>
            }
            description={
                <>
                    For the CLI, CI and scripts. <LearnMore href="/docs/api" />
                </>
            }
            wide
        >
            {apiKeys.length === 0 ? (
                <EmptyState
                    className="st-keys-empty"
                    icon={KeyIcon}
                    title="No API keys yet"
                    description={
                        <>
                            <span className="font-mono">fastploy login</span> makes one for the CLI.
                        </>
                    }
                />
            ) : (
                <div className="table-wrap">
                    <table className="data-table st-keys">
                        <thead>
                            <tr>
                                <th>Name</th>
                                <th>Last used</th>
                                <th>Expires</th>
                                <th>
                                    <span className="sr-only">Actions</span>
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {paged.items.map((key) => {
                                const Icon = key.source === "CLI" ? TerminalIcon : RocketIcon;
                                return (
                                    <tr key={key.id} className="row">
                                        <td>
                                            <div className="st-key-name">
                                                <Icon aria-hidden />
                                                <div className="stack-2">
                                                    <span title={key.name}>{key.name}</span>
                                                    <span>{keySummary(key)}</span>
                                                </div>
                                            </div>
                                        </td>
                                        <td className="nowrap text-ink-2">
                                            <LastUsed apiKey={key} />
                                        </td>
                                        <td
                                            className={cn(
                                                "nowrap",
                                                keyExpiresSoon(key) ? "text-warning" : "text-ink-2",
                                            )}
                                        >
                                            {key.expiresAt ? formatDate(key.expiresAt) : "Never"}
                                        </td>
                                        <td className="st-actions-cell">
                                            <div className="row-actions">
                                                <Button
                                                    variant="ghost"
                                                    size="icon-sm"
                                                    onClick={Actions.handler(() => handleDelete(key))}
                                                    aria-label={`Delete API key ${key.name}`}
                                                >
                                                    <TrashIcon />
                                                </Button>
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                    {paged.pager}
                </div>
            )}
            <div>
                <Button size="sm" variant="outline" onClick={() => setCreating(true)}>
                    <PlusIcon aria-hidden />
                    Create API key
                </Button>
            </div>
            <CreateApiKeyDialog projects={projects} open={creating} onOpenChange={setCreating} />
        </SetSection>
    );
}
