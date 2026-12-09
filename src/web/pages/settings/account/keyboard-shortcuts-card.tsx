import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Kbd } from "@/web/components/ui/kbd";
import { Label } from "@/web/components/ui/label";
import { Switch } from "@/web/components/ui/switch";
import { useLetterShortcuts } from "@/web/lib/palette/letter-shortcuts";

/**
 * Whether `G` then a letter opens pages. Single-key shortcuts can collide with voice control and screen readers'
 * keys, so they can be turned off (WCAG 2.1.4); ⌘K and the palette stay.
 */
export default function KeyboardShortcutsCard() {
    const [on, setOn] = useLetterShortcuts();
    return (
        <Card>
            <CardHeader>
                <CardTitle>Keyboard shortcuts</CardTitle>
                <CardDescription>⌘K always opens the palette. This browser remembers the choice.</CardDescription>
            </CardHeader>
            <CardContent>
                <Label className="flex items-center gap-3">
                    <Switch checked={on} onCheckedChange={setOn} />
                    <span className="flex items-center gap-1">
                        Letter shortcuts, such as <Kbd>G</Kbd> then <Kbd>P</Kbd> for Projects
                    </span>
                </Label>
            </CardContent>
        </Card>
    );
}
