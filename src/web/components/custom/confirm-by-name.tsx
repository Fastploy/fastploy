import { CopyButton } from "@/web/components/custom/copy-button";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";

/**
 * The name a destructive action asks for before it runs. The name can be copied, so confirming is
 * deliberate without retyping a long name letter by letter.
 */
export function ConfirmByName({
    id,
    name,
    value,
    onChange,
    disabled,
}: {
    id: string;
    name: string;
    value: string;
    onChange: (value: string) => void;
    disabled?: boolean;
}) {
    return (
        <div className="flex flex-col gap-2">
            <div className="flex min-w-0 items-center gap-1">
                <Label htmlFor={id} className="min-w-0 wrap-anywhere">
                    Enter <span className="font-mono">{name}</span> to confirm
                </Label>
                <CopyButton value={name} label={name} className="size-6" />
            </div>
            <Input
                id={id}
                value={value}
                autoComplete="off"
                spellCheck={false}
                disabled={disabled}
                onChange={(event) => onChange(event.target.value)}
            />
        </div>
    );
}
