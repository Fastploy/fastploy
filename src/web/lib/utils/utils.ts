import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * The type scale (`text-heading-16`, `text-copy-13`, `text-button-14`, …) is custom, so tailwind-merge
 * would read it as a text colour and drop it whenever a colour such as `text-muted-foreground` follows.
 */
const TYPE_SCALE = /^(heading|copy|label|button)-\d+$/;

const twMerge = extendTailwindMerge({
    extend: { classGroups: { "font-size": [{ text: [(value: string) => TYPE_SCALE.test(value)] }] } },
});

export function cn(...inputs: ClassValue[]) {
    return twMerge(clsx(inputs));
}
