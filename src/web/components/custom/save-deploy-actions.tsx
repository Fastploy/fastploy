import { useState } from "react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Loader } from "@/web/components/ui/loader";
import { useSingleFlightCallback } from "@/web/lib/hooks/use-single-flight-callback";
import { Actions } from "@/web/lib/utils/actions.utils";

/**
 * The last step of every setup in Fastploy — an App's source, a new Compose Stack, a Stack edit —
 * ends with the same pair: save quietly, or save and deploy. Only one submission runs at a time.
 */
export function SaveDeployActions({
    save,
    disabled = false,
    deployDisabled = false,
}: {
    save: (deploy: boolean) => Promise<void>;
    disabled?: boolean;
    /** Deploying is blocked (e.g. errors to fix) while saving still works. */
    deployDisabled?: boolean;
}) {
    const [pending, setPending] = useState<"save" | "deploy" | null>(null);
    const submit = useSingleFlightCallback(async (deploy: boolean) => {
        setPending(deploy ? "deploy" : "save");
        try {
            await Actions.handle(() => save(deploy));
        } finally {
            setPending(null);
        }
    });
    return (
        <>
            <Button
                type="button"
                variant="ghost"
                onClick={() => void submit(false)}
                disabled={disabled || pending !== null}
            >
                {pending === "save" && <Loader />}
                Save only
            </Button>
            <Button
                type="button"
                variant="brand"
                onClick={() => void submit(true)}
                disabled={disabled || deployDisabled || pending !== null}
            >
                {pending === "deploy" ? <Loader /> : <ProductIcon.deployment />}
                Save and deploy
            </Button>
        </>
    );
}
