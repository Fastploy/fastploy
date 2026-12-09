import React, { useEffect, useId } from "react";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { confirmButtonVariant } from "./confirm-dialog.utils";
import { CopyButton } from "./copy-button";

export function InputDialog() {
    const inputId = useId();
    const { isDialogOpen, data, closeDialog } = useInputDialog();
    const [inputValue, setInputValue] = React.useState<string>(data?.inputValue ?? "");

    useEffect(() => {
        setInputValue(data?.inputValue ?? "");
    }, [data]);

    if (!data?.input) {
        return null;
    }
    const inputValid = isValidDialogInput(inputValue, data);
    const closeAndClear = (result?: string) => {
        setInputValue("");
        closeDialog(result);
    };

    return (
        <Dialog open={isDialogOpen} onOpenChange={(open) => !open && closeAndClear()}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>{data.title}</DialogTitle>
                    {data.description && <DialogDescription>{data.description}</DialogDescription>}
                </DialogHeader>
                <DialogBody className="space-y-2">
                    <div className="flex flex-col gap-3">
                        {data.confirmationValue !== undefined ? (
                            // A typed-name confirmation reads the same everywhere, with the name to copy.
                            <div className="flex min-w-0 items-center gap-1">
                                <Label htmlFor={inputId} className="min-w-0 wrap-anywhere">
                                    Enter <span className="font-mono">{data.confirmationValue}</span> to confirm
                                </Label>
                                <CopyButton
                                    value={data.confirmationValue}
                                    label={data.confirmationValue}
                                    className="size-6"
                                />
                            </div>
                        ) : (
                            data.fieldName && <Label htmlFor={inputId}>{data.fieldName}</Label>
                        )}
                        <Input
                            data-autofocus=""
                            id={inputId}
                            type={data.inputType ?? "text"}
                            autoComplete={data.autoComplete}
                            inputMode={data.inputMode}
                            maxLength={data.maxLength}
                            pattern={data.pattern}
                            value={inputValue}
                            placeholder={data.placeholder}
                            aria-invalid={Boolean(inputValue) && !inputValid}
                            onKeyUp={(key) => {
                                if (key.key === "Enter" && inputValid) {
                                    closeAndClear(inputValue);
                                }
                            }}
                            onChange={(e) => setInputValue(e.target.value)}
                        />
                    </div>
                    {data.confirmationValue !== undefined && inputValue && !inputValid && (
                        <p className="text-copy-13 text-danger">
                            Enter <span className="font-mono">{data.confirmationValue}</span> exactly.
                        </p>
                    )}
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={() => closeAndClear(undefined)}>
                        {data.cancelButton ?? "Cancel"}
                    </Button>
                    <Button
                        variant={confirmButtonVariant(data)}
                        disabled={!inputValid}
                        onClick={() => {
                            if (!inputValid) return;
                            closeAndClear(inputValue);
                        }}
                    >
                        {data.okButton ?? "OK"}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function isValidDialogInput(inputValue: string, data: NonNullable<ReturnType<typeof useInputDialog.getState>["data"]>) {
    const matchesPattern = data.pattern === undefined || new RegExp(`^(?:${data.pattern})$`).test(inputValue);
    return (
        Boolean(inputValue) &&
        (data.maxLength === undefined || inputValue.length <= data.maxLength) &&
        matchesPattern &&
        (data.confirmationValue === undefined || inputValue === data.confirmationValue)
    );
}
