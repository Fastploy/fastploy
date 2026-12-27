import { SERVER_ROLE_CHOICES, type ServerRole, serverRolesLabel } from "@/shared/model/server-info.model";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { cn } from "@/web/lib/utils/utils";

const keyOf = (roles: readonly ServerRole[]) => roles.join(",");

/** The choice's roles for a value of the select, or undefined for none of them. */
function rolesOf(key: string) {
    return SERVER_ROLE_CHOICES.find((roles) => keyOf(roles) === key);
}

/** The roles of a Server as one choice: Apps, databases or both, or Builds, with or without Web traffic, or Web traffic alone. */
export function ServerRolesSelect({
    id,
    value,
    onChange,
    className,
}: {
    id: string;
    value: readonly ServerRole[];
    onChange: (roles: ServerRole[]) => void;
    className?: string;
}) {
    return (
        <Select
            value={keyOf(value)}
            onValueChange={(key) => {
                const roles = rolesOf(key);
                if (roles) onChange([...roles]);
            }}
        >
            <SelectTrigger id={id} className={cn("h-8", className)}>
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                {SERVER_ROLE_CHOICES.map((roles) => (
                    <SelectItem key={keyOf(roles)} value={keyOf(roles)}>
                        {serverRolesLabel(roles)}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}
