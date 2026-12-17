import { IconBoxMultipleFilled as Box } from "@tabler/icons-react";
import { useState } from "react";
import { resolveAppIconSource } from "@/web/lib/utils/app-icon.utils";
import { cn } from "@/web/lib/utils/utils";

export function AppNodeLogo({
    app,
    label,
    className,
}: {
    app: { appType: string; iconSource?: string | null };
    label: string;
    className?: string;
}) {
    const iconSource = resolveAppIconSource(app);
    const [failedIconSource, setFailedIconSource] = useState<string>();
    const showImage = !!iconSource && failedIconSource !== iconSource;

    return (
        <span
            className={cn(
                "flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full border shadow-sm",
                showImage ? "bg-brand-mark p-2" : "bg-accent text-accent-foreground",
                className,
            )}
        >
            {showImage ? (
                <img
                    src={iconSource}
                    alt={`${label} logo`}
                    width={24}
                    height={24}
                    className="size-6 object-contain"
                    onError={() => setFailedIconSource(iconSource)}
                />
            ) : (
                <Box className="size-4" aria-hidden="true" />
            )}
        </span>
    );
}
