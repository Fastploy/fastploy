import { IconAlertTriangleFilled as Warning } from "@tabler/icons-react";
import type { ImageInspectionModel } from "@/shared/model/container-registry-connection-edit.model";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import type { Lookup } from "./use-image-picker";

const portsText = (ports: number[]) => {
    if (ports.length === 0) return "It exposes no port.";
    return ports.length === 1 ? `It exposes port ${ports[0]}.` : `It exposes ports ${ports.join(", ")}.`;
};

/**
 * One line on how a Server pulls the image: with which Container Registry and which ports it exposes, or what
 * stops the pull, with a link to add a connection when none covers a private image.
 */
export function ImagePullNote({ inspection }: { inspection: Lookup<ImageInspectionModel> }) {
    const { loading, value, error } = inspection;
    if (loading)
        return (
            <p className="flex items-center gap-2 text-copy-13 text-muted-foreground" role="status">
                <Loader className="size-3.5" /> Checking the image…
            </p>
        );
    if (error) return <p className="text-copy-13 text-danger">{error}</p>;
    if (!value) return null;
    if (value.problem)
        return (
            <p className="flex items-start gap-2 text-copy-13 text-warning">
                <Warning className="mt-1 size-3.5 shrink-0" aria-hidden />
                <span>
                    {value.message}{" "}
                    {!value.connection && value.problem !== "not_found" && value.problem !== "unreachable" && (
                        <Link href="/settings/integrations" className="underline underline-offset-4">
                            Add a Container Registry
                        </Link>
                    )}
                </span>
            </p>
        );
    return (
        <p className="text-copy-13 text-muted-foreground">
            {value.connection ? `Pulled with ${value.connection.name}.` : "Pulled without credentials."}{" "}
            {portsText(value.ports)}
        </p>
    );
}
