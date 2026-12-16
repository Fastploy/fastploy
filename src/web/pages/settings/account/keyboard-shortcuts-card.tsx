import { toast } from "sonner";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Kbd } from "@/web/components/ui/kbd";
import { Switch } from "@/web/components/ui/switch";
import { useLetterShortcuts } from "@/web/lib/palette/letter-shortcuts";
import { SetRow } from "../settings-parts";

/**
 * Whether `G` then a letter opens pages. Single-key shortcuts can collide with voice control and screen readers'
 * keys, so they can be turned off (WCAG 2.1.4); ⌘K and the palette stay. It applies at once, as a switch does.
 */
export default function KeyboardShortcutsRow() {
    const [on, setOn] = useLetterShortcuts();
    return (
        <SetRow
            label={
                <>
                    Keyboard shortcuts
                    <HelpHint label="About keyboard shortcuts">
                        ⌘K always opens the palette. This browser remembers the choice.
                    </HelpHint>
                </>
            }
            hint={
                <>
                    Letter shortcuts, such as <Kbd>G</Kbd> then <Kbd>P</Kbd> for Projects
                </>
            }
        >
            <Switch
                aria-label="Keyboard shortcuts"
                checked={on}
                onCheckedChange={(next) => {
                    setOn(next);
                    toast.success(next ? "Keyboard shortcuts on" : "Keyboard shortcuts off");
                }}
            />
        </SetRow>
    );
}
