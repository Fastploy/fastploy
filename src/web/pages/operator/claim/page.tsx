import { IconKey } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import CenteredPage from "@/web/components/custom/centered-page";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import ClaimForm from "./claim-form";

export default function PlatformClaimPage() {
    const { me, permissions } = usePermissions();
    const operator = Boolean(permissions?.operator);
    const claim = useApiQuery(appContracts.getPlatformClaim, {}, { enabled: Boolean(me) && !operator });
    // An operator has nothing to claim: their console is where this leads.
    if (operator)
        return (
            <CenteredPage icon={IconKey} title="You're on the platform team">
                <Button asChild>
                    <Link href="/operator">Open the platform console</Link>
                </Button>
            </CenteredPage>
        );
    if (!me || !claim.data) return <Skeleton className="mx-auto mt-24 h-64 w-full max-w-md" />;
    if (claim.data.claimed)
        return (
            <CenteredPage
                icon={IconKey}
                title="Platform already claimed"
                description="Ask a platform owner to invite your account."
            />
        );
    return (
        <CenteredPage
            icon={IconKey}
            title="Claim platform owner"
            description={`Signed in as ${me.user.email}. This account becomes the first platform owner.`}
        >
            <div className="w-full">
                <ClaimForm />
            </div>
        </CenteredPage>
    );
}
