import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { OperatorChange } from "@/shared/model/operator-change.model";
import { useApiContext } from "@/web/lib/api/api-provider";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useInputDialog } from "@/web/lib/states/zustand.states";

/** Confirms one change with a two-factor code; the confirmation spends only on that change. */
export function useOperatorStepUp() {
    const { client } = useApiContext();
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    return async (change: OperatorChange) => {
        // A refused change leaves its confirmation unspent, so trying the same change again needs no new code. When
        // the server can't say, a code is asked for.
        const held = await client
            .call(appContracts.hasOperatorConfirmation, { query: change })
            .catch(() => ({ active: false }));
        if (held.active) return true;
        try {
            const code = await openInputDialog({
                title: "Confirm it's you",
                description: "Enter the 6-digit code from your authenticator app.",
                fieldName: "Code",
                inputType: "password",
                autoComplete: "one-time-code",
                inputMode: "numeric",
                maxLength: 6,
                pattern: "[0-9]{6}",
                placeholder: "123456",
                okButton: "Verify",
            });
            if (!code) return;
            await client.call(appContracts.confirmOperatorChange, { body: { code, change } });
            return true;
        } catch (error) {
            toast.error(presentFailure(error).summary);
            return undefined;
        }
    };
}
