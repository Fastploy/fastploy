import { useId } from "react";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { CopyButton } from "./copy-button";

export default function CopyInputField({
    label,
    value,
    secret = false,
}: {
    label: string;
    value: string;
    secret?: boolean;
}) {
    const inputId = useId();

    return (
        <div className="flex flex-col gap-3">
            <Label htmlFor={inputId} className="text-copy-13 text-muted-foreground">
                {label}
            </Label>
            <div className="flex items-center gap-2">
                <Input id={inputId} value={secret ? "***************" : value} className="font-mono text-xs" readOnly />
                <CopyButton value={value} label={label} />
            </div>
        </div>
    );
}
