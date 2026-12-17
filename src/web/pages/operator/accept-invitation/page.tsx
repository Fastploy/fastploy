import { ProductIcon } from "@/web/components/custom/product-icons";

import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { OperatorAuthCard } from "../operator-auth";
import AcceptButton from "./accept-button";

/** Joining the platform team from an invitation link, signed in with the invited email. */
export default function PlatformInvitationPage() {
    const { me } = usePermissions();
    if (!me) return <OperatorAuthCard loading />;
    return (
        <OperatorAuthCard
            icon={ProductIcon.team}
            title="Join the platform team"
            lede={
                <>
                    Signed in as <strong>{me.user.email}</strong>. Only the invited email can accept, and accepting
                    signs out your other sessions.
                </>
            }
        >
            <AcceptButton />
        </OperatorAuthCard>
    );
}
