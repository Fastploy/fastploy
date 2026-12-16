import type { ComponentType, ReactNode } from "react";
import {
    PublicBrand,
    PublicCard,
    PublicFooter,
    PublicMark,
    PublicPage,
    PublicTitle,
} from "@/web/components/custom/public-page";
import { Skeleton } from "@/web/components/ui/skeleton";

/**
 * A console page that stands alone (claiming the platform, joining its team): the same card on the dot grid as
 * sign-in and the other public pages, with a mark, the title and what follows.
 */
export function OperatorAuthCard({
    icon,
    tone,
    title,
    lede,
    children,
    loading,
}: {
    icon?: ComponentType<{ "aria-hidden"?: boolean | "true" }>;
    tone?: "ok";
    title?: string;
    lede?: ReactNode;
    children?: ReactNode;
    /** While the account loads: the card at its own size, so nothing moves when it fills in. */
    loading?: boolean;
}) {
    return (
        <PublicPage
            title={title}
            footer={
                <PublicFooter>
                    <a href="/auth">Sign in</a>
                </PublicFooter>
            }
        >
            <PublicCard>
                <PublicBrand />
                {loading ? (
                    <div className="grid gap-3" role="status" aria-label="Loading">
                        <Skeleton className="size-10 rounded-lg" />
                        <Skeleton className="h-6 w-56" />
                        <Skeleton className="h-4 w-full" />
                        <Skeleton className="h-9 w-full" />
                    </div>
                ) : (
                    <>
                        {icon && <PublicMark icon={icon} tone={tone} />}
                        <PublicTitle title={title} lede={lede} />
                        {children}
                    </>
                )}
            </PublicCard>
        </PublicPage>
    );
}
