import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import type { StackService } from "@/shared/model/stack.model";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import { AppNodeLogo } from "@/web/components/custom/app-node-logo";

export function StackServiceIdentity({ service, appType }: { service: StackService; appType?: string }) {
    const type = appType ?? service.configuration?.appType ?? "APP";
    return (
        <div className="flex min-w-0 items-center gap-2">
            <AppNodeLogo app={{ appType: type }} label={service.name} />
            <div className="min-w-0">
                <p className="truncate text-sm font-medium">{service.name}</p>
                <p className="text-xs text-muted-foreground">{typeLabel(type)}</p>
            </div>
        </div>
    );
}

/** A database's engine as people write it, such as "PostgreSQL"; any other type as a word, such as "App". */
function typeLabel(type: string) {
    const engine = databaseEngineLabel(type);
    return engine === type ? enumLabel(type) : engine;
}
