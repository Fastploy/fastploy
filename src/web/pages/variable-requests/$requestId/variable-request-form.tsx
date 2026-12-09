import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { VariableRequestStatusModel } from "@/shared/model/variable-request.model";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";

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

    if (current.completedAt)
        return <p className="text-copy-14 text-muted-foreground">All values saved. You can close this tab.</p>;
    if (current.expired)
        return <p className="text-copy-14 text-muted-foreground">This request expired. Ask for a new link.</p>;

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
                <div key={name} className="space-y-2">
                    <Label htmlFor={`variable-${name}`} className="font-mono">
                        {name}
                    </Label>
                    <Input
                        id={`variable-${name}`}
                        type="password"
                        autoComplete="off"
                        value={values[name] ?? ""}
                        placeholder={saved.has(name) ? "Saved. Type to replace." : ""}
                        onChange={(event) => setValues({ ...values, [name]: event.target.value })}
                    />
                </div>
            ))}
            {error && <p className="text-copy-14 text-danger">{error}</p>}
            <Button type="submit" className="w-full" disabled={pending || !Object.values(values).some(Boolean)}>
                Save values
            </Button>
        </form>
    );
}
