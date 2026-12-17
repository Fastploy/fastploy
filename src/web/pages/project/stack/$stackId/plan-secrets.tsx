import { IconCheck as Check, IconKeyFilled as Key } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { FilePlan } from "@/shared/model/fastploy-plan.model";
import type { FileStackWorkspaceModel } from "@/shared/model/file-stack.model";
import { Alert, AlertDescription, AlertTitle } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Toast } from "@/web/lib/utils/toast.utils";
import { asActionResult } from "../../app/$appId/use-app-setting-save";

/**
 * The secrets fastploy.yaml lists that have no value yet. People who can change the Stack set each one right
 * here for a service that already has an App, or ask someone else for them; Zeeli Vault keeps its own.
 */
export default function PlanSecrets({
    stack,
    plan,
    canWrite,
}: {
    stack: FileStackWorkspaceModel;
    plan: Pick<FilePlan, "missingSecrets" | "secretSource">;
    canWrite: boolean;
}) {
    const navigate = useNavigate();
    const editable = plan.secretSource === "fastploy" && canWrite;
    const memberOf = (service: string) => stack.members.find(({ serviceName }) => serviceName === service);

    const requestSecrets = useApiMutation(appContracts.requestStackSecrets, { problems: "caller" });
    const ask = async (appId: string, names: string[]) => {
        const request = await Toast.fromMutation(() =>
            requestSecrets.mutateAsync({ params: { stackId: stack.id }, body: { appId, names } }),
        );
        if (request) await navigate({ href: `/variable-requests/${request.id}` });
    };

    return (
        <Alert>
            <Key className="h-4 w-4" />
            <AlertTitle>Secrets without a value</AlertTitle>
            <AlertDescription className="space-y-3">
                {plan.missingSecrets.map(({ service, names }) => {
                    const member = editable ? memberOf(service) : undefined;
                    return (
                        <div key={service} className="space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                                <span>
                                    {service}: <span className="font-mono">{names.join(", ")}</span>
                                </span>
                                {member && (
                                    <Button size="sm" variant="ghost" onClick={() => void ask(member.appId, names)}>
                                        Ask someone else
                                    </Button>
                                )}
                            </div>
                            {member &&
                                names.map((name) => (
                                    <SecretInput key={name} stackId={stack.id} service={service} name={name} />
                                ))}
                        </div>
                    );
                })}
                <p>
                    {plan.secretSource === "vault"
                        ? `Add them to the Zeeli Vault environment linked to ${stack.environmentName}.`
                        : "A service without an App yet gets its values once the plan is applied."}
                </p>
            </AlertDescription>
        </Alert>
    );
}

/** One secret's value, saved as the App's variable; the value never shows once typed. */
function SecretInput({ stackId, service, name }: { stackId: string; service: string; name: string }) {
    const secret = useApiMutation(appContracts.setStackSecret, { problems: "caller" });
    const id = useId();
    const [value, setValue] = useState("");
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);

    const save = async () => {
        setSaving(true);
        try {
            const result = await Toast.fromAction(
                () => asActionResult(() => secret.mutateAsync({ params: { stackId }, body: { service, name, value } })),
                `${name} saved`,
                `Saving ${name}…`,
            );
            if (result.status !== "success") return;
            setSaved(true);
            setValue("");
        } finally {
            setSaving(false);
        }
    };

    if (saved)
        return (
            <p className="flex items-center gap-2 text-copy-13">
                <Check className="size-4 text-success" aria-hidden="true" />
                <span className="font-mono">{name}</span> saved
            </p>
        );
    return (
        <form
            className="flex flex-wrap items-center gap-2"
            action={() => {
                if (value) void save();
            }}
        >
            <label htmlFor={id} className="min-w-40 font-mono text-copy-13">
                {name}
            </label>
            <Input
                id={id}
                type="password"
                autoComplete="off"
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder="Value"
                className="w-64 max-w-full"
            />
            <Button type="submit" size="sm" disabled={!value || saving}>
                Save
            </Button>
        </form>
    );
}
