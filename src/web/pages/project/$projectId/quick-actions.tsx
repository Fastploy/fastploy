import { ProductIcon } from "@/web/components/custom/product-icons";

/**
 * The second way to add a repository or image, shown on the selected row (and on every row on touch screens):
 * the row itself deploys it now, and this adds it without deploying and opens its Variables (⌘Enter), so it waits
 * in the deploy bar. Only an icon, so the row keeps its name readable; the menu's footer names both keys.
 */
export function QuickActions({ onVariablesFirst }: { onVariablesFirst: () => void }) {
    return (
        <button
            type="button"
            data-alternate=""
            aria-label="Add variables first"
            title="Add variables first (⌘↵)"
            onClick={(event) => {
                // The row itself deploys; this button is the other choice.
                event.stopPropagation();
                onVariablesFirst();
            }}
            className="hidden size-6 items-center justify-center rounded-control text-muted-foreground outline-none transition-colors duration-fast hover:bg-surface-hover hover:text-foreground focus-visible:focus-ring group-data-[selected=true]:inline-flex pointer-coarse:inline-flex"
        >
            <ProductIcon.variables className="size-4" />
        </button>
    );
}
