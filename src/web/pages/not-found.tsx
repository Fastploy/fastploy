import { IconMapPinOff as MapPinOff } from "@tabler/icons-react";
import CenteredPage from "@/web/components/custom/centered-page";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";

/** A page that is not here, such as a Project that was deleted or belongs to another Organization. */
export default function NotFound() {
    return (
        <CenteredPage icon={MapPinOff} title="This page isn't here" description="It may have been renamed or deleted.">
            <div className="flex flex-wrap justify-center gap-2">
                <Button asChild>
                    <Link href="/">Back to Overview</Link>
                </Button>
                <Button variant="ghost" asChild>
                    <Link href="/projects">Projects</Link>
                </Button>
            </div>
        </CenteredPage>
    );
}
