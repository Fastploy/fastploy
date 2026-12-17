import { IconCheck, IconKeyFilled, IconLockFilled } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { OperatorAuthCard } from "../operator-auth";
import ClaimForm from "./claim-form";

/** Claiming the platform: the first owner pastes the bootstrap token; anyone after that is told who to ask. */
export default function PlatformClaimPage() {
    const { me, permissions } = usePermissions();
    const operator = Boolean(permissions?.operator);
    const claim = useApiQuery(appContracts.getPlatformClaim, {}, { enabled: Boolean(me) && !operator });
    const signedInAs = me && (
        <>
            Signed in as <strong>{me.user.email}</strong>.
        </>
    );
    // An operator has nothing to claim: their console is where this leads.
    if (operator)
        return (
            <OperatorAuthCard icon={IconCheck} tone="ok" title="You're on the platform team" lede={signedInAs}>
                <Button asChild className="w-full">
                    <Link href="/operator">Open the platform console</Link>
                </Button>
            </OperatorAuthCard>
        );
    if (!me || !claim.data) return <OperatorAuthCard loading />;
    if (claim.data.claimed)
        return (
            <OperatorAuthCard
                icon={IconLockFilled}
                title="Platform already claimed"
                lede="Ask a platform owner to invite your account."
            />
        );
    return (
        <OperatorAuthCard
            icon={IconKeyFilled}
            title="Claim platform owner"
            lede={<>{signedInAs} This account becomes the first platform owner.</>}
        >
            <ClaimForm />
        </OperatorAuthCard>
    );
}
