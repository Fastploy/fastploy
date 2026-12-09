import { IconUsersGroup } from "@tabler/icons-react";
import CenteredPage from "@/web/components/custom/centered-page";
import { Skeleton } from "@/web/components/ui/skeleton";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import AcceptButton from "./accept-button";

export default function PlatformInvitationPage() {
    const { me } = usePermissions();
    if (!me) return <Skeleton className="mx-auto mt-24 h-64 w-full max-w-md" />;
    return (
        <CenteredPage
            icon={IconUsersGroup}
            title="Join the platform team"
            description={`Signed in as ${me.user.email}. Only the invited email can accept, and accepting signs out your other sessions.`}
        >
            <AcceptButton />
        </CenteredPage>
    );
}
