import { useState } from "react";

/** A dialog's open state: its own when it has a trigger, the caller's when a menu item opens it. */
export function useOpenState(open?: boolean, onOpenChange?: (open: boolean) => void) {
    const [own, setOwn] = useState(false);
    return [open ?? own, onOpenChange ?? setOwn] as const;
}
