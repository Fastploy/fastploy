import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import { type TotpModel, totpZodModel } from "@/shared/model/totp.model";
import { CopyButton } from "@/web/components/custom/copy-button";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { Form } from "@/web/components/ui/form";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";

/** Sets up an authenticator, or replaces the one in use when `replace` is set. */
export default function TotpCreateDialog({
    children,
    replace = false,
}: {
    children: React.ReactNode;
    replace?: boolean;
}) {
    const queryClient = useQueryClient();
    const [isOpen, setIsOpen] = React.useState(false);
    const [isLoading, setIsLoading] = React.useState(false);
    const [totpQrCode, setTotpQrCode] = React.useState<string | null>(null);
    const [backupCodes, setBackupCodes] = React.useState<string[]>([]);

    const form = useForm<TotpModel>({
        resolver: zodResolver(totpZodModel),
        defaultValues: {
            password: "",
            totp: "",
        },
    });

    const resetDialog = () => {
        form.reset();
        setTotpQrCode(null);
        setBackupCodes([]);
    };

    const startEnrollment = async (data: TotpModel) => {
        setIsLoading(true);
        try {
            const { data: enrollment, error } = await authClient.twoFactor.enable({
                password: data.password,
                issuer: "Fastploy",
                method: "totp",
            });
            if (error) {
                throw new Error(error.message ?? "Couldn't start setup. Try again.");
            }
            if (enrollment.method !== "totp") {
                throw new Error("Couldn't start setup. Try again.");
            }
            const { toDataURL } = await import("qrcode");
            setTotpQrCode(await toDataURL(enrollment.totpURI));
            setBackupCodes(enrollment.backupCodes);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "Couldn't start setup. Try again.");
        } finally {
            setIsLoading(false);
        }
    };

    const verifyEnrollment = async (data: TotpModel) => {
        if (data.totp.length !== 6) {
            form.setError("totp", { message: "Enter the 6-digit code." });
            return;
        }
        setIsLoading(true);
        try {
            const { error } = await authClient.twoFactor.verifyTotp({
                code: data.totp,
                trustDevice: false,
            });
            if (error) {
                throw new Error(error.message ?? "That code didn't work. Try the next one.");
            }
            toast.success(replace ? "Authenticator replaced" : "Two-factor authentication is on");
            setIsOpen(false);
            resetDialog();
            // Two-factor sign-in shows from /me.
            await queryClient.invalidateQueries({ queryKey: keys.prefix(appContracts.getMe) });
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "That code didn't work. Try the next one.");
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <Dialog
            open={isOpen}
            onOpenChange={(open) => {
                setIsOpen(open);
                if (!open) resetDialog();
            }}
        >
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent size="md">
                <DialogHeader>
                    <DialogTitle>{replace ? "Replace authenticator" : "Set up two-factor authentication"}</DialogTitle>
                    <DialogDescription>
                        {totpQrCode
                            ? "Scan the code with your authenticator app, then enter the code it shows."
                            : "Enter your password to start."}
                    </DialogDescription>
                </DialogHeader>
                <Form {...form}>
                    <form
                        onSubmit={Actions.handler(form.handleSubmit(totpQrCode ? verifyEnrollment : startEnrollment))}
                        className="contents"
                    >
                        <DialogBody className="space-y-4">
                            {!totpQrCode && (
                                <InputFormField
                                    control={form.control}
                                    name="password"
                                    label={<>Current password</>}
                                    inputProps={{ type: "password", autoComplete: "current-password" }}
                                />
                            )}
                            {totpQrCode && (
                                <>
                                    <img
                                        className="mx-auto"
                                        src={totpQrCode}
                                        alt="Authenticator QR code"
                                        width={240}
                                        height={240}
                                    />
                                    <div className="rounded-lg border bg-console p-3">
                                        <div className="mb-2 flex items-center justify-between gap-2">
                                            <p className="text-label-13">Save these backup codes</p>
                                            <CopyButton value={backupCodes.join("\n")} label="backup codes" />
                                        </div>
                                        <div className="grid grid-cols-2 gap-1 font-mono text-sm">
                                            {backupCodes.map((code) => (
                                                <span key={code}>{code}</span>
                                            ))}
                                        </div>
                                    </div>
                                    <InputFormField
                                        control={form.control}
                                        name="totp"
                                        label="Code"
                                        inputProps={{ inputMode: "numeric", autoComplete: "one-time-code" }}
                                    />
                                </>
                            )}
                        </DialogBody>
                        <DialogFooter>
                            <Button
                                type="button"
                                variant="outline"
                                onClick={() => {
                                    setIsOpen(false);
                                    resetDialog();
                                }}
                            >
                                Cancel
                            </Button>
                            <Button type="submit" disabled={isLoading}>
                                {isLoading ? "Working…" : totpQrCode ? "Turn on" : "Continue"}
                            </Button>
                        </DialogFooter>
                    </form>
                </Form>
            </DialogContent>
        </Dialog>
    );
}
