import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { asActionResult } from "../../use-app-setting-save";

type KeyState =
    | { status: "ready"; key: string | undefined }
    | { status: "loading"; key: undefined }
    | { status: "error"; key: undefined; failedUrl: string };

export function useGitSshKey({
    appId,
    gitUrl,
    initialKey,
    active,
}: {
    appId: string;
    gitUrl: string | null | undefined;
    initialKey: string | undefined;
    active: boolean;
}) {
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const ensuring = useApiMutation(appContracts.ensureAppGitSshKey, { problems: "caller" });
    const regenerating = useApiMutation(appContracts.regenerateAppGitSshKey, { problems: "caller" });
    const [keyState, setKeyState] = useState<KeyState>({ status: "ready", key: initialKey });
    const publicKey = keyState.key;
    const isEnsuringKey = keyState.status === "loading";
    const ensureKey = useCallback(async () => {
        if (
            !gitUrl?.trim() ||
            publicKey ||
            isEnsuringKey ||
            (keyState.status === "error" && keyState.failedUrl === gitUrl)
        )
            return;
        setKeyState({ status: "loading", key: undefined });
        try {
            const { publicKey: key } = await Actions.run(() =>
                asActionResult(() => ensuring.mutateAsync({ params: { appId } })),
            );
            setKeyState({ status: "ready", key });
        } catch (error) {
            setKeyState({ status: "error", key: undefined, failedUrl: gitUrl });
            throw error;
        }
    }, [appId, gitUrl, publicKey, isEnsuringKey, keyState, ensuring.mutateAsync]);
    useEffect(() => {
        if (active) void Actions.handle(ensureKey);
    }, [active, ensureKey]);
    const regenerateKey = () =>
        Actions.handle(async () => {
            const confirmed = await openConfirmDialog({
                title: "Regenerate deploy key?",
                description: "Add the new key to your Git provider before the next deploy.",
                okButton: "Regenerate",
            });
            if (!confirmed) return;
            const { publicKey: key } = await Actions.run(() =>
                asActionResult(() => regenerating.mutateAsync({ params: { appId } })),
            );
            setKeyState({ status: "ready", key });
            toast.success("Deploy key regenerated");
        });
    return { publicKey, isEnsuringKey, regenerateKey };
}
