import { IconAlertTriangleFilled } from "@tabler/icons-react";
import { StatePage } from "@/web/components/custom/state-page";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";

export default function ErrorPage() {
    return (
        <StatePage
            icon={IconAlertTriangleFilled}
            title="Something broke on our side"
            actions={
                <>
                    <Button onClick={() => window.history.back()}>Try again</Button>
                    <Button variant="outline" asChild>
                        <Link href="/">Back to Overview</Link>
                    </Button>
                </>
            }
        />
    );
}
