import { IconCheck as Check, IconChevronLeft as ChevronLeft } from "@tabler/icons-react";
import type { ComponentType, ReactNode } from "react";
import { Button } from "@/web/components/ui/button";
import { cn } from "@/web/lib/utils/utils";

/**
 * Pieces every guided setup in Fastploy shares, so connecting an App's source and creating a
 * Compose Stack feel like the same product: step progress, source tiles, and the footer.
 */

/** A segmented bar with the current step named beneath it. */
export function WizardProgress({ steps, current }: { steps: string[]; current: number }) {
    const index = Math.min(Math.max(current, 0), steps.length - 1);
    return (
        <div className="space-y-2">
            <div className="flex gap-2" aria-hidden="true">
                {steps.map((step, stepIndex) => (
                    <div key={step} className="h-1 flex-1 overflow-hidden rounded-full bg-surface-active">
                        <div
                            className={cn(
                                "h-full rounded-full bg-foreground transition-all duration-base",
                                stepIndex <= index ? "w-full" : "w-0",
                            )}
                        />
                    </div>
                ))}
            </div>
            <p className="text-copy-13 text-muted-foreground">
                Step {index + 1} of {steps.length} · <span className="text-foreground">{steps[index]}</span>
            </p>
        </div>
    );
}

export type ChoiceTileOption<T extends string> = {
    value: T;
    label: string;
    description: string;
    icon: ComponentType<{ className?: string }>;
    disabled?: boolean;
};

/** Mutually exclusive choices as large tiles, e.g. where an App's or Stack's code comes from. */
export function ChoiceTiles<T extends string>({
    options,
    value,
    onChange,
    label,
}: {
    options: ChoiceTileOption<T>[];
    value: T | undefined;
    onChange: (value: T) => void;
    label: string;
}) {
    return (
        <fieldset className="grid min-w-0 gap-3 md:grid-cols-2">
            <legend className="sr-only">{label}</legend>
            {options.map((option) => {
                const selected = value === option.value;
                return (
                    <button
                        key={option.value}
                        type="button"
                        aria-pressed={selected}
                        disabled={option.disabled}
                        onClick={() => onChange(option.value)}
                        className={cn(
                            "flex min-h-28 flex-col items-start gap-3 rounded-lg border bg-card p-4 text-left transition-colors duration-fast focus-visible:focus-ring",
                            selected ? "border-foreground/60 bg-surface-hover" : "hover:bg-surface-hover/60",
                            option.disabled && "cursor-not-allowed opacity-50 hover:bg-card",
                        )}
                    >
                        <span className="flex w-full items-center justify-between">
                            <span
                                aria-hidden="true"
                                className="flex size-9 items-center justify-center rounded-lg border bg-background"
                            >
                                <option.icon className="size-[18px]" />
                            </span>
                            {selected && <Check className="size-4 text-foreground" aria-hidden="true" />}
                        </span>
                        <span>
                            <span className="block text-heading-14">{option.label}</span>
                            <span className="mt-1 block text-copy-13 text-muted-foreground">{option.description}</span>
                        </span>
                    </button>
                );
            })}
        </fieldset>
    );
}

/** Back on the left, the step's actions on the right. */
export function WizardFooter({
    onBack,
    backDisabled,
    children,
    hint,
}: {
    onBack?: () => void;
    backDisabled?: boolean;
    children: ReactNode;
    /** One line beside the actions, e.g. why deploying is blocked. */
    hint?: ReactNode;
}) {
    return (
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
            <div>
                {onBack && (
                    <Button type="button" variant="outline" onClick={onBack} disabled={backDisabled}>
                        <ChevronLeft /> Back
                    </Button>
                )}
            </div>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                {hint && <span className="text-copy-13 text-muted-foreground">{hint}</span>}
                {children}
            </div>
        </div>
    );
}
