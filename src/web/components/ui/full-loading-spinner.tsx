import { cn } from "@/web/lib/utils/utils";
import { Spinner } from "./spinner";

export default function FullLoadingSpinner() {
    return (
        <div className={cn("flex", "items-center", "justify-center", "h-full", "py-4")}>
            <Spinner className="size-6" />
        </div>
    );
}
