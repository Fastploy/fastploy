import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import { CopyButton } from "@/web/components/custom/copy-button";
import { LearnMore } from "@/web/components/custom/learn-more";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/web/components/ui/card";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Input } from "@/web/components/ui/input";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { maskedDeployHookUrl } from "./deploy-hook.utils";

/**
 * A URL any CI can POST to deploy this App, for every kind of source. Fastploy keeps only a hash of it, so the
 * URL is shown once, right after it is made.
 */
export default function DeployHookInfo({
    app,
    role,
    hasDeployHook,
}: {
    app: AppExtendedModel;
    role: RolePermissionEnum;
    hasDeployHook: boolean;
}) {
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const [deployHookUrl, setDeployHookUrl] = useState<string | undefined>(undefined);
    const writer = role === RolePermissionEnum.READWRITE;

    const replacement = useApiMutation(appContracts.replaceDeployHook, { problems: "caller" });

    const create = async (message: string) => {
        const result = await Toast.fromMutation(() => replacement.mutateAsync({ params: { appId: app.id } }), message);
        if (result?.deployHookId)
            setDeployHookUrl(`${window.location.origin}/api/v1/deploy-hook?id=${result.deployHookId}`);
    };

    const regenerate = async () => {
        const confirmed = await openConfirmDialog({
            title: "Regenerate Deploy hook?",
            description: "The current URL stops working.",
            okButton: "Regenerate",
        });
        if (confirmed) await create("Deploy hook regenerated");
    };

    return (
        <Card>
            <CardHeader>
                <CardTitle>Deploy hook</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
                {deployHookUrl && (
                    <div className="flex items-center gap-2">
                        <Input
                            value={maskedDeployHookUrl(deployHookUrl)}
                            readOnly
                            aria-label="Deploy hook URL"
                            className="min-w-0 flex-1 font-mono"
                        />
                        <CopyButton value={deployHookUrl} label="Deploy hook URL" />
                    </div>
                )}
                {deployHookUrl || hasDeployHook ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-copy-13 text-muted-foreground">
                            {deployHookUrl
                                ? "Copy it now. You won't see it again."
                                : "This App has a Deploy hook. Its URL was shown once, when it was made."}
                        </p>
                        {writer && (
                            <Button type="button" variant="outline" size="sm" onClick={Actions.handler(regenerate)}>
                                Regenerate
                            </Button>
                        )}
                    </div>
                ) : (
                    writer && (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={Actions.handler(() => create("Deploy hook created"))}
                        >
                            Create URL
                        </Button>
                    )
                )}
                <p className="flex flex-wrap items-center gap-x-2 text-copy-13 text-muted-foreground">
                    Anyone with this URL can deploy. Keep it secret.
                    {app.sourceType === "CONTAINER" && (
                        <HelpHint>
                            Add <code>&amp;tag=v1.2.3</code> to deploy that tag of the image; the App keeps it.
                        </HelpHint>
                    )}
                    <LearnMore href="/docs/deploy-hooks" />
                </p>
            </CardContent>
        </Card>
    );
}
