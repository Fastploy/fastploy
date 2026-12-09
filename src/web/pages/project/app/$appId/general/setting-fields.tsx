import { IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { Control, FieldPath, FieldValues } from "react-hook-form";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/web/components/ui/collapsible";
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Switch } from "@/web/components/ui/switch";
import { cn } from "@/web/lib/utils/utils";
import { FileMark } from "../managed-by-file";

/**
 * A field label with an optional "?" and, for the fields in `file`, the fastploy.yaml mark after it. Both sit
 * outside the label so they never become part of the control's name. Use inside a `FormItem`.
 */
export function FieldLabel({ children, hint, file }: { children: ReactNode; hint?: ReactNode; file?: string[] }) {
    return (
        <div className="flex min-w-0 items-center gap-2">
            <FormLabel>{children}</FormLabel>
            {hint && <HelpHint>{hint}</HelpHint>}
            {file && <FileMark fields={file} />}
        </div>
    );
}

/** An on/off setting in the shape of `SwitchFormField`, with room for a hint and the fastploy.yaml mark. */
export function SwitchField<TValues extends FieldValues, TName extends FieldPath<TValues>, TOutput = TValues>({
    control,
    name,
    label,
    hint,
    file,
    description,
    disabled,
}: {
    control: Control<TValues, unknown, TOutput>;
    name: TName;
    label: ReactNode;
    hint?: ReactNode;
    file?: string[];
    description?: ReactNode;
    disabled?: boolean;
}) {
    return (
        <FormField
            control={control}
            name={name}
            render={({ field }) => (
                <FormItem className="flex-row items-center justify-between gap-6">
                    <div className="min-w-0 space-y-1">
                        <FieldLabel hint={hint} file={file}>
                            {label}
                        </FieldLabel>
                        {description && <FormDescription>{description}</FormDescription>}
                        <FormMessage />
                    </div>
                    <FormControl>
                        <Switch
                            checked={!!field.value}
                            onCheckedChange={field.onChange}
                            disabled={disabled || field.disabled}
                        />
                    </FormControl>
                </FormItem>
            )}
        />
    );
}

/** A folded group of rarely changed fields, such as timing or limits. */
export function Disclosure({
    title,
    defaultOpen = false,
    children,
}: {
    title: string;
    defaultOpen?: boolean;
    children: ReactNode;
}) {
    return (
        <Collapsible defaultOpen={defaultOpen} className="group/disclosure space-y-4">
            <CollapsibleTrigger type="button" className={disclosureButtonClass}>
                {title}
                <IconChevronDown
                    aria-hidden="true"
                    className={cn(chevronClass, "group-data-[state=open]/disclosure:rotate-180")}
                />
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-4">{children}</CollapsibleContent>
        </Collapsible>
    );
}

/** A settings section's own Advanced: what few Apps need, named in its summary, folded until it is opened or already holds something. */
export function Advanced({
    summary,
    defaultOpen = false,
    children,
}: {
    summary: string;
    defaultOpen?: boolean;
    children: ReactNode;
}) {
    return (
        <Collapsible defaultOpen={defaultOpen} className="group/disclosure space-y-6">
            <CollapsibleTrigger type="button" className={disclosureButtonClass}>
                <IconChevronRight
                    aria-hidden="true"
                    className={cn(chevronClass, "group-data-[state=open]/disclosure:rotate-90")}
                />
                <span>
                    Advanced <span className="text-tertiary">· {summary}</span>
                </span>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-8">{children}</CollapsibleContent>
        </Collapsible>
    );
}

/** One part of a settings section with a heading of its own, such as Public networking under Networking. */
export function Subsection({
    title,
    accessory,
    children,
}: {
    title: string;
    accessory?: ReactNode;
    children: ReactNode;
}) {
    return (
        <div className="space-y-4">
            <h3 className="flex items-center gap-2 text-heading-14">
                {title}
                {accessory}
            </h3>
            {children}
        </div>
    );
}

const disclosureButtonClass =
    "flex items-center gap-2 rounded-sm text-label-14 text-muted-foreground outline-none transition-colors duration-fast hover:text-foreground focus-visible:focus-ring";
const chevronClass = "size-4 shrink-0 transition-transform duration-fast";
