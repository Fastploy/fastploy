import { isValidElement, type ReactNode } from "react";
export const ReactNodeUtils = {
    getTextFromReactElement(element: React.ReactNode): string {
        if (typeof element === "string" || typeof element === "number") {
            return element.toString();
        }
        if (
            isValidElement<{
                children?: ReactNode;
            }>(element)
        ) {
            return ReactNodeUtils.getTextFromReactElement(element.props.children);
        }
        if (Array.isArray(element)) {
            return element.map((child) => ReactNodeUtils.getTextFromReactElement(child)).join("");
        }
        return "";
    },
};
