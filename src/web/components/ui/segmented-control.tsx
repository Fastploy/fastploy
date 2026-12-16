import * as React from "react";
import { cn } from "@/web/lib/utils/utils";
import { useSlidingPill } from "./use-sliding-pill";

/**
 * One choice among a few options shown side by side, such as a time zone or a chart range: native radio buttons in
 * the look of segmented tabs, so arrow keys move between them. Tabs are for switching panels; a control that only
 * sets a value has no panel for a tab to point at, which assistive technology reports as broken.
 */
type SegmentedControlContextValue = { name: string; value: string; choose: (value: string) => void };

const SegmentedControlContext = React.createContext<SegmentedControlContextValue | null>(null);

type SegmentedControlProps = Omit<React.ComponentPropsWithoutRef<"div">, "onChange" | "role"> & {
    value: string;
    onValueChange: (value: string) => void;
};

function SegmentedControl({ value, onValueChange, className, children, ...props }: SegmentedControlProps) {
    const name = React.useId();
    const context = React.useMemo(() => ({ name, value, choose: onValueChange }), [name, value, onValueChange]);
    const { listRef, pillRef } = useSlidingPill<HTMLDivElement>();
    return (
        <SegmentedControlContext.Provider value={context}>
            <div ref={listRef} role="radiogroup" className={cn("seg", className)} {...props}>
                <span ref={pillRef} className="seg-pill" aria-hidden />
                {children}
            </div>
        </SegmentedControlContext.Provider>
    );
}

type SegmentedControlItemProps = {
    value: string;
    disabled?: boolean;
    className?: string;
    /** The option's name when its visible text is only an icon on small screens. */
    "aria-label"?: string;
    children: React.ReactNode;
};

function SegmentedControlItem({ value, disabled, className, children, ...props }: SegmentedControlItemProps) {
    const context = React.useContext(SegmentedControlContext);
    if (!context) throw new Error("SegmentedControlItem must be inside a SegmentedControl.");
    const checked = context.value === value;
    return (
        <label data-state={checked ? "active" : "inactive"} className={className}>
            <input
                type="radio"
                className="absolute inset-0 cursor-pointer opacity-0"
                name={context.name}
                value={value}
                checked={checked}
                disabled={disabled}
                onChange={() => context.choose(value)}
                aria-label={props["aria-label"]}
            />
            {children}
        </label>
    );
}

export { SegmentedControl, SegmentedControlItem };
