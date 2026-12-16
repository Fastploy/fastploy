import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { DeviceApprovalModel } from "@/shared/model/cli-device.model";
import { restApiKeyRoleChoices } from "@/shared/model/rest-api-key.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { type ChecklistProject, ProjectChecklist } from "@/web/components/custom/project-checklist";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";

type Outcome = "approved" | "denied";

/** Approve or deny one CLI login, choosing what its key may do. */
export function DeviceApproval({
    userCode,
    organizationName,
    projects,
}: {
    userCode: string;
    organizationName: string;
    projects: ChecklistProject[];
}) {
    const [approval, setApproval] = useState<Required<DeviceApprovalModel>>({ role: "FULL", projectIds: [] });
    const [error, setError] = useState<string>();
    const [outcome, setOutcome] = useState<Outcome>();
    const approve = useApiMutation(appContracts.approveDeviceLogin, { problems: "caller" });
    const deny = useApiMutation(appContracts.denyDeviceLogin, { problems: "caller" });
    const pending = approve.isPending || deny.isPending;

    const decide = async (next: Outcome) => {
        setError(undefined);
        try {
            if (next === "approved") await approve.mutateAsync({ body: { code: userCode, ...approval } });
            else await deny.mutateAsync({ body: { code: userCode } });
            setOutcome(next);
        } catch (failure) {
            setError(presentFailure(failure).summary);
        }
    };

    if (outcome)
        return (
            <p className="pb-notice" role="status">
                {outcome === "approved"
                    ? "Your terminal is signed in. You can close this tab."
                    : "Denied. Your terminal isn't signed in."}
            </p>
        );

    return (
        <div className="pb-stack pb-device">
            <div className="pb-device-code">
                <b>{userCode}</b>
                <span>Approve only if your terminal shows this code.</span>
            </div>
            <div className="field">
                <span className="label">Organization</span>
                <span className="pb-org-line">{organizationName}</span>
            </div>
            <div className="field">
                <Label htmlFor="device-role">Access</Label>
                <ChoiceSelect
                    triggerProps={{ id: "device-role" }}
                    value={approval.role}
                    onValueChange={(role) => setApproval({ ...approval, role: role as (typeof approval)["role"] })}
                    options={restApiKeyRoleChoices.map(([value, label]) => ({ value, label }))}
                />
            </div>
            {projects.length > 0 && (
                <div className="field">
                    <span className="label">Projects</span>
                    <div className="pb-projects">
                        <ProjectChecklist
                            projects={projects}
                            value={approval.projectIds}
                            onChange={(projectIds) => setApproval({ ...approval, projectIds })}
                        />
                    </div>
                    <span className="hint">None selected = all Projects.</span>
                </div>
            )}
            {error && (
                <p className="pb-error" role="alert">
                    {error}
                </p>
            )}
            <div className="pb-two-btn">
                <Button size="lg" disabled={pending} onClick={Actions.handler(() => decide("approved"))}>
                    Approve
                </Button>
                <Button
                    size="lg"
                    variant="outline"
                    disabled={pending}
                    onClick={Actions.handler(() => decide("denied"))}
                >
                    Deny
                </Button>
            </div>
        </div>
    );
}

/** Asks for the code when the link came without one, or with one that expired. */
export function DeviceCodeForm({ invalid }: { invalid: boolean }) {
    const navigate = useNavigate();
    const [code, setCode] = useState("");
    return (
        <form
            className="pb-form"
            onSubmit={(event) => {
                event.preventDefault();
                CatchUtils.detach(
                    navigate({ href: `/device?code=${encodeURIComponent(code.trim())}` }),
                    "open the device code",
                );
            }}
        >
            {invalid && (
                <p className="pb-notice" role="status">
                    That code expired or was already used. Run fastploy login again.
                </p>
            )}
            <div className="field">
                <Label htmlFor="device-code">Code</Label>
                <Input
                    id="device-code"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    placeholder="ABCD-EFGH"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono"
                />
            </div>
            <Button type="submit" size="lg" disabled={!code.trim()}>
                Continue
            </Button>
        </form>
    );
}
