import { IconEyeFilled as Eye, type TablerIcon as IconComponent, IconRefresh as RefreshCw } from "@tabler/icons-react";
import { type ComponentProps, useId } from "react";
import { IconEyeOffGlyph } from "@/web/components/custom/eye-off-glyph";
import { Alert, AlertDescription, AlertTitle } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { Loader } from "@/web/components/ui/loader";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";

export function IconInput({
    icon: Icon,
    label,
    className,
    ...props
}: ComponentProps<typeof Input> & { icon: IconComponent; label: string }) {
    const generatedId = useId();
    const id = props.id ?? generatedId;
    return (
        <div className="flex flex-col gap-3">
            <Label htmlFor={id}>{label}</Label>
            <div className="relative">
                <Icon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input className={cn("pl-9", className)} {...props} id={id} />
            </div>
        </div>
    );
}

export function SecretInput({
    icon: Icon,
    label,
    value,
    visible,
    onVisibleChange,
    onChange,
    note,
}: {
    icon: IconComponent;
    label: string;
    value: string;
    visible: boolean;
    onVisibleChange: (visible: boolean) => void;
    onChange: (value: string) => void;
    note?: string | false;
}) {
    const EyeIcon = visible ? IconEyeOffGlyph : Eye;
    const id = useId();
    return (
        <div className="flex flex-col gap-3">
            <Label htmlFor={id}>{label}</Label>
            <div className="relative">
                <Icon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                    id={id}
                    className="pl-9 pr-12"
                    type={visible ? "text" : "password"}
                    value={value}
                    onChange={(event) => onChange(event.target.value)}
                />
                <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2"
                    onClick={() => onVisibleChange(!visible)}
                >
                    <EyeIcon className="h-4 w-4" />
                    <span className="sr-only">{visible ? "Hide secret" : "Show secret"}</span>
                </Button>
            </div>
            {note && <p className="text-copy-13 text-muted-foreground">{note}</p>}
        </div>
    );
}

export function BranchLoadingState({
    loading,
    error,
    onRetry,
}: {
    loading: boolean;
    error: string | null;
    onRetry: () => Promise<boolean>;
}) {
    if (loading) {
        return (
            <div className="flex items-center gap-2 rounded-md border p-3 text-sm text-muted-foreground">
                <Loader className="h-4 w-4" />
                Loading branches…
            </div>
        );
    }

    if (!error) {
        return null;
    }

    return (
        <Alert variant="destructive">
            <AlertTitle>Branches could not be loaded</AlertTitle>
            <AlertDescription className="space-y-3">
                <p>{error}</p>
                <Button type="button" variant="outline" onClick={Actions.handler(onRetry)}>
                    <RefreshCw className="h-4 w-4" />
                    Retry
                </Button>
            </AlertDescription>
        </Alert>
    );
}

export function SummaryRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
    return (
        <div className="grid gap-1 md:grid-cols-[180px_minmax(0,1fr)] md:items-center">
            <p className="text-sm text-muted-foreground">{label}</p>
            <p className={cn("truncate text-sm font-medium", mono && "font-mono")}>{value || "Not configured"}</p>
        </div>
    );
}

export function SecretSummaryRow({
    label,
    value,
    visible,
    onVisibleChange,
}: {
    label: string;
    value: string;
    visible: boolean;
    onVisibleChange: (visible: boolean) => void;
}) {
    const EyeIcon = visible ? IconEyeOffGlyph : Eye;
    const displayValue = value ? (visible ? value : "************") : "Not configured";
    return (
        <div className="grid gap-1 md:grid-cols-[180px_minmax(0,1fr)] md:items-center">
            <p className="text-sm text-muted-foreground">{label}</p>
            <div className="flex min-w-0 items-center gap-2">
                <p className="truncate font-mono text-sm font-medium">{displayValue}</p>
                {!!value && (
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 shrink-0"
                        onClick={() => onVisibleChange(!visible)}
                    >
                        <EyeIcon className="h-4 w-4" />
                        <span className="sr-only">{visible ? "Hide secret" : "Show secret"}</span>
                    </Button>
                )}
            </div>
        </div>
    );
}
