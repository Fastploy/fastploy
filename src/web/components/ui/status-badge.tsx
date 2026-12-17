import {
    IconAlertCircleFilled,
    IconAlertTriangleFilled,
    IconCircleCheckFilled,
    IconCircleDotFilled,
    IconInfoCircleFilled,
} from "@tabler/icons-react";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { describeStatus, type StatusObject } from "@/shared/status/registry";
import type { StatusTone } from "@/shared/status/tone";
import { cn } from "@/web/lib/utils/utils";
import { Loader } from "./loader";

// Never narrower than its words: a tight column or grid cell must not push the text out of the tint.
// The design's `.chip` (design-components.css): neutral with a hairline, a tint only for what needs action.
const statusBadgeVariants = cva("chip min-w-max shrink-0", {
    variants: {
        tone: {
            neutral: "",
            outline: "bg-transparent",
            info: "chip-accent",
            warning: "chip-warn",
            success: "chip-ok",
            destructive: "chip-danger",
        },
        size: {
            default: "",
            // A chip inside a dense row or beside small text.
            sm: "h-5",
        },
    },
    defaultVariants: {
        tone: "neutral",
        size: "default",
    },
});

/** The shape beside each tone's word, so a state never rests on colour alone. */
const TONE_ICON: Record<StatusTone, React.ComponentType<{ "aria-hidden"?: boolean }>> = {
    success: IconCircleCheckFilled,
    destructive: IconAlertCircleFilled,
    warning: IconAlertTriangleFilled,
    info: IconInfoCircleFilled,
    neutral: IconCircleDotFilled,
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

// Work in progress is the design's warn colour, the loader's own; connecting and setting up stay in accent.
const SETTING_UP = new Set(["ENROLLING", "VERIFYING", "CONNECTING"]);

function busyTone(tone: StatusTone, busy: boolean | undefined, status: string | null | undefined): StatusTone {
    if (!busy || tone !== "info" || SETTING_UP.has(status?.toUpperCase() ?? "")) return tone;
    return "warning";
}

function chipContent(props: StatusBadgeProps) {
    if (props.object === undefined) {
        const { busy, icon, tone, children, ...rest } = props;
        return {
            rest,
            tone: tone === "info" ? busyTone(tone, busy, null) : tone,
            busy,
            icon,
            children,
            title: undefined,
        };
    }
    const { object, status, ...rest } = props;
    const { label, tone, description, busy } = describeStatus(object, status);
    const Icon = TONE_ICON[tone];
    return {
        rest,
        tone: busyTone(tone, busy, status),
        busy,
        icon: busy ? undefined : <Icon aria-hidden />,
        children: label,
        title: description,
    };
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
            {busy && <Loader size="sm" className="text-current" />}
            {icon && <span className="flex shrink-0 items-center">{icon}</span>}
            {children}
        </span>
    );
});
StatusBadge.displayName = "StatusBadge";

export { StatusBadge };
