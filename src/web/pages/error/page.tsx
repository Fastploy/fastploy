import { IconAlertTriangleFilled as Warning } from "@tabler/icons-react";
import CenteredPage from "@/web/components/custom/centered-page";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";

export default function ErrorPage() {
    return (
        <CenteredPage icon={Warning} title="Something broke on our side.">
            <div className="flex gap-2">
                <Button onClick={() => window.history.back()}>Try again</Button>
                <Button variant="outline" asChild>
                    <Link href="/">Back to Overview</Link>
                </Button>
            </div>
        </CenteredPage>
    );
}
