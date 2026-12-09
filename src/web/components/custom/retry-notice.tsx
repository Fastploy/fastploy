import { Button } from "@/web/components/ui/button";

export default function RetryNotice({ message, onRetry }: { message: string; onRetry: () => Promise<unknown> }) {
    return (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-copy-14">
            <p className="text-muted-foreground">{message}</p>
            <Button variant="outline" size="sm" onClick={() => void onRetry()}>
                Retry
            </Button>
        </div>
    );
}
