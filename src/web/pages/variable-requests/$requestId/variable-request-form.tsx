import { IconCheck, IconClock, IconEye, IconEyeOff } from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { VariableRequestStatusModel } from "@/shared/model/variable-request.model";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { cn } from "@/web/lib/utils/utils";

/** One masked field per requested name. Names that already have a value may be left empty. */
export function VariableRequestForm({ requestId, status }: { requestId: string; status: VariableRequestStatusModel }) {
    const [values, setValues] = useState<Record<string, string>>({});
    const fulfil = useApiMutation(appContracts.fulfillVariableRequest, {
        problems: "caller",
        onSuccess: () => setValues({}),
    });
    const current = fulfil.data ?? status;
    const error = fulfil.error ? presentFailure(fulfil.error).summary : undefined;
    const pending = fulfil.isPending;

    if (current.completedAt) return <Outcome done text="All values saved. You can close this tab." />;
    if (current.expired) return <Outcome text="This request expired. Ask for a new link." />;

    const saved = new Set(current.set);
    return (
        <form
            className="space-y-4"
            onSubmit={(event) => {
                event.preventDefault();
                fulfil.mutate({ params: { requestId }, body: { values } });
            }}
        >
            {current.names.map((name) => (
                <SecretField
                    key={name}
                    name={name}
                    saved={saved.has(name)}
                    value={values[name] ?? ""}
                    onChange={(value) => setValues({ ...values, [name]: value })}
                />
            ))}
            {error && <p className="text-copy-14 text-danger">{error}</p>}
            <Button type="submit" className="w-full" disabled={pending || !Object.values(values).some(Boolean)}>
                Save values
            </Button>
        </form>
    );
}

/** A requested name, whether it has a value already, and its masked field with a reveal button. */
function SecretField({
    name,
    saved,
    value,
    onChange,
}: {
    name: string;
    saved: boolean;
    value: string;
    onChange: (value: string) => void;
}) {
    const [shown, setShown] = useState(false);
    const id = `variable-${name}`;
    return (
        <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
                <Label htmlFor={id} className="font-mono">
                    {name}
                </Label>
                <span className={cn("text-label-12", saved ? "text-success" : "text-muted-foreground")}>
                    {saved ? "Saved" : "Required"}
                </span>
            </div>
            <div className="relative">
                <Input
                    id={id}
                    type={shown ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    className="pr-9 font-mono"
                    value={value}
                    placeholder={saved ? "Saved. Type to replace." : ""}
                    onChange={(event) => onChange(event.target.value)}
                />
                <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="-translate-y-1/2 absolute top-1/2 right-1 size-7"
                    aria-label={shown ? `Hide ${name}` : `Show ${name}`}
                    aria-pressed={shown}
                    onClick={() => setShown(!shown)}
                >
                    {shown ? <IconEyeOff /> : <IconEye />}
                </Button>
            </div>
        </div>
    );
}

/** A request that needs nothing more: saved, or expired. */
function Outcome({ done = false, text }: { done?: boolean; text: string }) {
    const Icon = done ? IconCheck : IconClock;
    return (
        <p className="flex items-center gap-2 text-copy-14 text-muted-foreground">
            <Icon className={cn("size-4 shrink-0", done ? "text-success" : "text-warning")} aria-hidden="true" />
            {text}
        </p>
    );
}
