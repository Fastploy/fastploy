import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import { Button } from "@/web/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/web/components/ui/card";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { authClient } from "@/web/lib/auth-client";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import TotpCreateDialog from "./totp-create-dialog";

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
        <Card>
            <CardHeader
                actions={
                    <StatusBadge tone={totpEnabled ? "success" : "neutral"}>{totpEnabled ? "On" : "Off"}</StatusBadge>
                }
            >
                <CardTitle>Two-factor authentication</CardTitle>
                <CardDescription>A code from your authenticator app, on top of your password.</CardDescription>
            </CardHeader>
            <CardFooter className="gap-3">
                <TotpCreateDialog replace={totpEnabled}>
                    <Button size="sm" variant={totpEnabled ? "outline" : "default"}>
                        {totpEnabled ? "Replace authenticator" : "Set up"}
                    </Button>
                </TotpCreateDialog>
                {totpEnabled && (
                    <Button
                        size="sm"
                        onClick={Actions.handler(deactivate)}
                        variant="ghost"
                        className="text-danger hover:text-danger"
                    >
                        Turn off
                    </Button>
                )}
            </CardFooter>
        </Card>
    );
}
