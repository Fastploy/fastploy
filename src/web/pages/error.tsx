import { IconAlertTriangle } from "@tabler/icons-react";
import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { CatchUtils } from "@/shared/utils/catch.utils";
import CenteredPage from "@/web/components/custom/centered-page";
import { Button } from "@/web/components/ui/button";

/**
 * A page that throws keeps the frame: the sidebar stays, and only the page offers a retry, which loads the route
 * again (its code and first reads) and shows the page in place of this.
 */
export default function PageError({ reset }: ErrorComponentProps) {
    const router = useRouter();
    const retry = () => {
        reset();
        CatchUtils.detach(router.invalidate(), "Loading the page again");
    };
    return (
        <CenteredPage icon={IconAlertTriangle} title="Something broke on our side">
            <Button onClick={retry}>Try again</Button>
        </CenteredPage>
    );
}
