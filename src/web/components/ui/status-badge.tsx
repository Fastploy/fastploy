import {
    IconAlertCircleFilled,
    IconAlertTriangleFilled,
    IconCircleCheckFilled,
    IconCircleDashed,
    IconInfoCircleFilled,
    IconLoader2,
} from "@tabler/icons-react";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { describeStatus, type StatusObject } from "@/shared/status/registry";
import type { StatusTone } from "@/shared/status/tone";
import { cn } from "@/web/lib/utils/utils";

// Never narrower than its words: a tight column or grid cell must not push the text out of the tint.
const statusBadgeVariants = cva(
    "inline-flex min-w-max shrink-0 items-center whitespace-nowrap rounded-chip font-medium",
    {
        variants: {
            tone: {
                // The tint carries the state; no ring, so a row of chips reads as labels, not buttons.
                neutral: "bg-surface-active text-muted-foreground",
                outline: "bg-transparent text-muted-foreground ring-1 ring-inset ring-border",
                info: "bg-info/12 text-info",
                warning: "bg-warning/12 text-warning",
                success: "bg-success/12 text-success",
                destructive: "bg-danger/12 text-danger",
                brand: "bg-brand/12 text-brand",
            },
            size: {
                default: "h-5 gap-1 px-2 text-label-12",
                sm: "h-[18px] gap-1 px-2 text-label-12",
            },
        },
        defaultVariants: {
            tone: "neutral",
            size: "default",
        },
    },
);

/** The shape beside each tone's word, so a state never rests on colour alone. */
const TONE_ICON: Record<StatusTone, React.ComponentType<{ "aria-hidden"?: boolean }>> = {
    success: IconCircleCheckFilled,
    destructive: IconAlertCircleFilled,
    warning: IconAlertTriangleFilled,
    info: IconInfoCircleFilled,
    neutral: IconCircleDashed,
};

type ChipProps = React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof statusBadgeVariants>;

/** A chip's tint, for a plain labelled chip that is not an object's status. */
export type StatusBadgeTone = NonNullable<ChipProps["tone"]>;

type StatusBadgeProps =
    | (ChipProps & {
          object?: undefined;
          status?: undefined;
          /** Work in progress: a small spinner before the word. A chip never carries a dot. */
          busy?: boolean;
          icon?: React.ReactNode;
      })
    | (Omit<ChipProps, "tone" | "children"> & {
          /** An object's status, in the registry's word, tone and icon (src/shared/status/registry.ts). */
          object: StatusObject;
          status: string | null | undefined;
      });

function chipContent(props: StatusBadgeProps) {
    if (props.object === undefined) {
        const { busy, icon, tone, children, ...rest } = props;
        return { rest, tone, busy, icon, children, title: undefined };
    }
    const { object, status, ...rest } = props;
    const { label, tone, description, busy } = describeStatus(object, status);
    const Icon = TONE_ICON[tone];
    return { rest, tone, busy, icon: busy ? undefined : <Icon aria-hidden />, children: label, title: description };
}

/**
 * The one status chip. Given `object` and `status`, it shows the registry's word with its icon and tone, and what the
 * status means as its title; given `tone` and words, it is a plain labelled chip.
 */
const StatusBadge = React.forwardRef<HTMLSpanElement, StatusBadgeProps>((props, ref) => {
    const { rest, tone, busy, icon, children, title } = chipContent(props);
    const { className, size, ...spanProps } = rest;
    return (
        <span
            ref={ref}
            title={title || undefined}
            className={cn(statusBadgeVariants({ tone, size }), className)}
            {...spanProps}
        >
            {busy && <IconLoader2 aria-hidden="true" className="size-3 shrink-0 animate-spin" />}
            {icon && <span className="flex shrink-0 items-center [&_svg]:size-3">{icon}</span>}
            {children}
        </span>
    );
});
StatusBadge.displayName = "StatusBadge";

export { StatusBadge };
