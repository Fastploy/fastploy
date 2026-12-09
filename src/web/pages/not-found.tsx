import { IconMapPinOff as MapPinOff } from "@tabler/icons-react";
import CenteredPage from "@/web/components/custom/centered-page";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";

export default function NotFound() {
    return (
        <CenteredPage icon={MapPinOff} title="Page not found.">
            <Button variant="outline" asChild>
                <Link href="/">Back to Overview</Link>
            </Button>
        </CenteredPage>
    );
}
