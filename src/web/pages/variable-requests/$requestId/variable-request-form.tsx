import { IconCircleCheckFilled, IconClockFilled, IconEyeFilled } from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { VariableRequestStatusModel } from "@/shared/model/variable-request.model";
import { IconEyeOffGlyph } from "@/web/components/custom/eye-off-glyph";
import { PublicMark, PublicTakeover, PublicTitle } from "@/web/components/custom/public-page";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Loader } from "@/web/components/ui/loader";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";

/** One masked field per requested name. Names that already have a value may be left empty. */
export function VariableRequestForm({
    requestId,
    status,
    destination,
}: {
    requestId: string;
    status: VariableRequestStatusModel;
    /** Where the values go, such as "Variables of api in Shop / Production". */
    destination: string;
}) {
    const [values, setValues] = useState<Record<string, string>>({});
    const fulfil = useApiMutation(appContracts.fulfillVariableRequest, {
        problems: "caller",
        onSuccess: () => setValues({}),
    });
    const current = fulfil.data ?? status;
    const error = fulfil.error ? presentFailure(fulfil.error).summary : undefined;
    const pending = fulfil.isPending;

    if (current.completedAt)
        return (
            <PublicTakeover>
                <PublicMark icon={IconCircleCheckFilled} tone="ok" />
                <PublicTitle
                    title="All values saved"
                    lede={
                        <>
                            Encrypted and saved to <strong>{destination}</strong>. You can close this tab and return to
                            your terminal.
                        </>
                    }
                />
            </PublicTakeover>
        );
    if (current.expired)
        return (
            <PublicTakeover>
                <PublicMark icon={IconClockFilled} tone="warn" />
                <PublicTitle
                    title="Request expired"
                    lede={
                        <>
                            This one-time link no longer takes values. Run{" "}
                            <span className="font-mono">fastploy env request</span> again for a new link, or add the
                            variables in the dashboard.
                        </>
                    }
                />
            </PublicTakeover>
        );

    const saved = new Set(current.set);
    return (
        <form
            className="pb-form"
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
            {error && (
                <p className="pb-error" role="alert">
                    {error}
                </p>
            )}
            <Button type="submit" size="lg" disabled={pending || !Object.values(values).some(Boolean)}>
                {pending && <Loader tone="ink" />}
                Save variables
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
        <div className="pb-secret">
            <div className="pb-secret-top">
                <label htmlFor={id}>{name}</label>
                <span className="pb-secret-tag" data-saved={saved || undefined}>
                    {saved ? "Saved. Type to replace." : "Not set yet"}
                </span>
            </div>
            <div className="pb-pw">
                <Input
                    id={id}
                    type={shown ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    value={value}
                    placeholder={saved ? "Leave blank to keep the saved value" : ""}
                    onChange={(event) => onChange(event.target.value)}
                />
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={shown ? `Hide ${name}` : `Show ${name}`}
                    aria-pressed={shown}
                    onClick={() => setShown(!shown)}
                >
                    {shown ? <IconEyeOffGlyph /> : <IconEyeFilled />}
                </Button>
            </div>
        </div>
    );
}
