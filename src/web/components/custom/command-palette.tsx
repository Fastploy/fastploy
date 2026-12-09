import { lazy, Suspense, useState } from "react";
import "@/web/lib/palette/commands";
import { usePaletteShortcuts } from "@/web/lib/palette/use-palette-shortcuts";
import { useCommandPalette } from "@/web/lib/states/zustand.states";

const CommandPaletteDialog = lazy(() => import("./command-palette-dialog"));

/**
 * ⌘K, and `G` then a letter. The sidebar renders the palette, so its dialog loads the first time it opens, not with
 * every page; the shortcuts work from the start.
 */
export default function CommandPalette() {
    const isOpen = useCommandPalette((state) => state.isOpen);
    const toggle = useCommandPalette((state) => state.toggle);
    const [opened, setOpened] = useState(false);
    if (isOpen && !opened) setOpened(true);
    usePaletteShortcuts(toggle);

    return opened ? (
        <Suspense fallback={null}>
            <CommandPaletteDialog />
        </Suspense>
    ) : null;
}
