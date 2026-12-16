import { type ReactNode, useEffect, useState } from "react";
import { createPortal } from "react-dom";

/** Renders `children` into the element with `id`, once the page that holds it has drawn it. */
export function SlotPortal({ id, children }: { id: string; children: ReactNode }) {
    const [target, setTarget] = useState<HTMLElement | null>(null);
    useEffect(() => setTarget(document.getElementById(id)), [id]);
    return target ? createPortal(children, target) : null;
}
