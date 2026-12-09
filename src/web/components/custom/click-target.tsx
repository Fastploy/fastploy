import { createElement, type HTMLAttributes, type KeyboardEvent } from "react";

type ClickTargetProps = HTMLAttributes<HTMLElement> & {
    as?: "div" | "span" | "tr";
};

export function ClickTarget({ as = "div", onKeyDown, ...props }: ClickTargetProps) {
    const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        onKeyDown?.(event);
        if (!event.defaultPrevented && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            event.currentTarget.click();
        }
    };

    return createElement(as, {
        ...props,
        role: "button",
        tabIndex: 0,
        onKeyDown: handleKeyDown,
    });
}
