import { IconCirclePlusFilled } from "@tabler/icons-react";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";

/** The way to connect a Server, the first of a new Compute or one more: the Add Server page. */
export function AddServerLink({ label = "Add Server" }: { label?: string }) {
    return (
        <Button asChild>
            <Link href="/compute/add">
                <IconCirclePlusFilled aria-hidden="true" />
                {label}
            </Link>
        </Button>
    );
}
