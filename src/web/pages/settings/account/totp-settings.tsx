import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import { Button } from "@/web/components/ui/button";
import { authClient } from "@/web/lib/auth-client";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import TotpCreateDialog from "./totp-create-dialog";

/** Two-factor authentication: on or off, then set it up, or replace the authenticator or turn it off. */
export default function ToTpSettings({ totpEnabled }: { totpEnabled: boolean }) {
    const queryClient = useQueryClient();
    const openInputDialog = useInputDialog((state) => state.openInputDialog);

    const deactivate = async () => {
        const password = await openInputDialog({
            title: "Turn off two-factor authentication?",
            description: "Signing in will only need your password. Enter it to confirm.",
            fieldName: "Current password",
            inputType: "password",
            okButton: "Turn off",
            destructive: true,
        });
        if (!password) return;
        const { error } = await authClient.twoFactor.disable({ password });
        if (error) {
            toast.error(error.message ?? "Couldn't turn it off. Check your password and try again.");
            return;
        }
        toast.success("Two-factor authentication turned off");
        // Two-factor sign-in shows from /me.
        await queryClient.invalidateQueries({ queryKey: keys.prefix(appContracts.getMe) });
    };

    return (
        <div className="st-twofa">
            <div className="stack-2">
                <span>
                    Two-factor authentication{" "}
                    <span className="status">
                        <span className={totpEnabled ? "dot ok" : "dot"} aria-hidden="true" />
                        {totpEnabled ? "On" : "Off"}
                    </span>
                </span>
                <span>A code from your authenticator app, on top of your password.</span>
            </div>
            <div className="actions">
                <TotpCreateDialog replace={totpEnabled}>
                    <Button size="sm" variant={totpEnabled ? "outline" : "default"}>
                        {totpEnabled ? "Replace authenticator" : "Set up"}
                    </Button>
                </TotpCreateDialog>
                {totpEnabled && (
                    <Button size="sm" onClick={Actions.handler(deactivate)} variant="ghost">
                        Turn off
                    </Button>
                )}
            </div>
        </div>
    );
}
