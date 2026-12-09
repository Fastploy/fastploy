import { Link } from "@/web/components/ui/link";

/**
 * The way out of a long explanation: a quiet link to the docs page that covers it. Detail lives in
 * /docs or a HelpHint, so helper text stays one short sentence. Underlined: inside muted text, its colour alone did
 * not set it apart enough (WCAG link-in-text-block).
 */
export function LearnMore({ href, children = "Learn more" }: { href: string; children?: string }) {
    return (
        <Link href={href} className="text-foreground underline underline-offset-2">
            {children}
        </Link>
    );
}
