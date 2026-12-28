import type { ReactNode } from "react";
import { cn } from "@/web/lib/utils/utils";

/** A card of settings, one row each. */
export function SettingRows({ className, children }: { className?: string; children: ReactNode }) {
    return <div className={cn("list-group", className)}>{children}</div>;
}

/** A setting on one row: its name and what it does, then its control at the end, under them on a phone. */
export function SettingRow({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
    return (
        <div className="setting-row">
            <div className="setting-words">
                <div className="setting-name">{label}</div>
                {hint && <div className="setting-hint">{hint}</div>}
            </div>
            <div className="setting-control">{children}</div>
        </div>
    );
}
