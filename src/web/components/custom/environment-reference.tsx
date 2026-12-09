/** How an App reads a variable: ${{environment.NAME}} for a shared variable, ${{service.NAME}} for a service's. */
export function EnvironmentReference({ scope = "environment", name = "NAME" }: { scope?: string; name?: string }) {
    return (
        <code className="rounded bg-surface-active px-1 py-1 font-mono text-copy-13 text-foreground">
            {"$"}
            {`{{${scope}.${name}}}`}
        </code>
    );
}
