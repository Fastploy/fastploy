import type { ComponentType, ReactNode } from "react";

/**
 * A page that can't show what was asked for, inside the frame: no access, or a failure (the design's
 * unauthorized.html). Its mark, what happened, and the ways on from here.
 */
export function StatePage({
    icon: Icon,
    title,
    children,
    actions,
}: {
    icon: ComponentType<{ "aria-hidden"?: boolean | "true" }>;
    title: string;
    children?: ReactNode;
    actions?: ReactNode;
}) {
    return (
        <div className="pb-state">
            <div className="pb-state-card">
                <span className="pb-state-mark">
                    <Icon aria-hidden="true" />
                </span>
                <div className="pb-state-text">
                    <h1>{title}</h1>
                    {children && <p>{children}</p>}
                </div>
                {actions && <div className="pb-state-acts">{actions}</div>}
            </div>
        </div>
    );
}
