import { cn } from "@/web/lib/utils/utils";
import { Loader } from "./loader";

/** Something is loading: the design's loader in the colour of the text around it, announced as "Loading". */
function Spinner({ className, "aria-label": label = "Loading" }: { className?: string; "aria-label"?: string }) {
    return <Loader label={label} className={cn("text-current", className)} />;
}

export { Spinner };
