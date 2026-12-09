import { IconAlertTriangle } from "@tabler/icons-react";
import type { ErrorComponentProps } from "@tanstack/react-router";
import CenteredPage from "@/web/components/custom/centered-page";
import { Button } from "@/web/components/ui/button";

/** A page that throws keeps the frame: the sidebar stays, and only the page offers a retry. */
export default function PageError({ reset }: ErrorComponentProps) {
    return (
        <CenteredPage icon={IconAlertTriangle} title="Something broke on our side">
            <Button onClick={reset}>Try again</Button>
        </CenteredPage>
    );
}
