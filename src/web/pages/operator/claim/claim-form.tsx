import { IconKeyFilled as KeyRound } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { Actions } from "@/web/lib/utils/actions.utils";
import { useOperatorChange } from "../use-operator-change";

export default function ClaimForm() {
    const navigate = useNavigate();
    const send = useOperatorChange(appContracts.claimPlatform);
    const [token, setToken] = useState("");
    const [pending, setPending] = useState(false);

    return (
        // react-doctor-disable-next-line react-doctor/no-prevent-default -- a client-side submission on purpose: the token goes to /api/app/platform/bootstrap through the typed client with a progress toast; there is no server function for a form action to call.
        <form
            className="grid gap-4"
            onSubmit={Actions.handler(async (event) => {
                event.preventDefault();
                setPending(true);
                try {
                    const claimed = await send(
                        { body: { token } },
                        "Platform owner access claimed.",
                        "Claiming platform owner access…",
                    );
                    if (claimed) await navigate({ href: "/operator" });
                } finally {
                    setPending(false);
                }
            })}
        >
            <div className="grid gap-2">
                <Label htmlFor="bootstrap-token">Bootstrap token</Label>
                <Input
                    id="bootstrap-token"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    placeholder="Paste the one-time token"
                    className="font-mono"
                    minLength={32}
                    required
                />
            </div>
            <Button type="submit" disabled={pending || token.length < 32} className="w-full">
                <KeyRound /> {pending ? "Claiming…" : "Claim platform owner"}
            </Button>
        </form>
    );
}
