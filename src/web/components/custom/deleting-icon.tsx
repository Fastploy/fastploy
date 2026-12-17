import { IconTrashFilled } from "@tabler/icons-react";
import { useSyncExternalStore } from "react";
import { cn } from "@/web/lib/utils/utils";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function watchReducedMotion(onChange: () => void) {
    const query = window.matchMedia(REDUCED_MOTION);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
}

/**
 * A trash can for something being deleted. While `moving`, its lid lifts on its hinge and settles again
 * (`fastploy-trash-lid` in globals.css). It stays still once the deletion is stuck, for anyone who asks for
 * less motion, and in the server's render, before that preference is known.
 */
export function DeletingIcon({ moving, className }: { moving: boolean; className?: string }) {
    const reducedMotion = useSyncExternalStore(
        watchReducedMotion,
        () => window.matchMedia(REDUCED_MOTION).matches,
        () => true,
    );
    return (
        <IconTrashFilled
            aria-hidden="true"
            className={cn("shrink-0", moving && !reducedMotion && "fastploy-trash-lid", className)}
        />
    );
}
