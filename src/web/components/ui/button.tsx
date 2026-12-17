import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

/**
 * The design's buttons (design-components.css): `default` is the light pill, one per view; `brand` is the orange
 * Deploy button and nothing else; `destructive` is the red tint, `destructive-solid` the red fill that confirms a
 * deletion; `outline` and `secondary` are the plain control; `ghost` has no fill until hovered.
 */
const buttonVariants = cva("focus-visible:focus-ring", {
    variants: {
        variant: {
            default: "btn btn-primary",
            brand: "btn btn-deploy",
            destructive: "btn btn-danger",
            "destructive-solid": "btn btn-danger-solid",
            outline: "btn",
            secondary: "btn",
            ghost: "btn btn-ghost",
            link: "link inline-flex items-center gap-1 whitespace-nowrap disabled:pointer-events-none disabled:opacity-45",
        },
        size: {
            default: "",
            xs: "btn-xs",
            sm: "btn-sm",
            lg: "btn-lg",
            icon: "",
            "icon-sm": "",
            "icon-xs": "",
        },
    },
    defaultVariants: {
        variant: "default",
        size: "default",
    },
});

/**
 * An icon-only button is the design's `.icon-btn`: ghost by default, with a hairline when it is an outlined one.
 * A destructive one stays quiet, as the design draws its trash buttons; the confirmation it opens is red.
 */
const iconButtonVariants = cva("icon-btn focus-visible:focus-ring", {
    variants: {
        variant: {
            default: "icon-btn-outline",
            brand: "btn-deploy",
            destructive: "",
            "destructive-solid": "btn-danger-solid",
            outline: "icon-btn-outline",
            secondary: "icon-btn-outline",
            ghost: "",
            link: "",
        },
        size: { icon: "", "icon-sm": "sm", "icon-xs": "xs" },
    },
});

type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;
type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>;

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: ButtonVariant | null;
    size?: ButtonSize | null;
    asChild?: boolean;
}

function buttonClasses(variant: ButtonVariant | null | undefined, size: ButtonSize | null | undefined) {
    if (size === "icon" || size === "icon-sm" || size === "icon-xs")
        return iconButtonVariants({ variant: variant ?? "default", size });
    return buttonVariants({ variant, size });
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
    ({ className, variant, size, asChild = false, ...props }, ref) => {
        const Comp = asChild ? Slot : "button";
        return <Comp className={cn(buttonClasses(variant, size), className)} ref={ref} {...props} />;
    },
);
Button.displayName = "Button";

export { Button };
