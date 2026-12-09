import type { ReactNode } from "react";
import { Tabs } from "@/web/components/ui/tabs";
import { useTabNavigation } from "@/web/lib/hooks/use-tab-navigation";

const TABS = new Set(["overview", "security", "updates", "settings"]);

/** The Compute's tabs; a tab it does not have opens the Overview. */
export default function ComputeDetailTabs({ children }: { children: ReactNode }) {
    const [tabName, openTab] = useTabNavigation();

    return (
        <Tabs value={TABS.has(tabName) ? tabName : "overview"} onValueChange={openTab} className="space-y-4">
            {children}
        </Tabs>
    );
}
