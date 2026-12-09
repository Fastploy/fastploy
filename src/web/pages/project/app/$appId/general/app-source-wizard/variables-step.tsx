import { EnvironmentReference } from "@/web/components/custom/environment-reference";
import { EnvironmentVariableEditor } from "@/web/components/custom/environment-variable-editor";

/** Optional variables before the first deploy, so the first build doesn't run without them. */
export function VariablesStep({ value, onChange }: { value: string; onChange: (value: string) => void }) {
    return (
        <div className="space-y-3">
            <p className="text-copy-14 text-muted-foreground">
                Optional. Paste a .env file; reference shared variables with <EnvironmentReference />.
            </p>
            <EnvironmentVariableEditor value={value} onChange={onChange} emptyMessage="No variables yet" />
        </div>
    );
}
