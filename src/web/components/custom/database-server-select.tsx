import type { DatabaseServers } from "@/shared/contracts/app/projects";
import { formatBytes } from "@/shared/format/number";
import { ChoiceSelect } from "@/web/components/custom/choice-select";

/** Not a Server id, which is a UUID. */
const AUTOMATIC = "+automatic";

type Server = DatabaseServers["servers"][number];

const serverLabel = ({ name, refusal, freeVolumeBytes, freeMemoryBytes }: Server) =>
    refusal ?? `${name} · ${formatBytes(freeVolumeBytes)} disk, ${formatBytes(freeMemoryBytes)} memory free`;

/** Automatic, naming the Server it takes now, then each Server for databases with what it has free or why it can't. */
export function DatabaseServerSelect({
    id,
    labelledBy,
    choices,
    value,
    onChange,
    disabled,
}: {
    id: string;
    /** The heading that names it, where no label does. */
    labelledBy?: string;
    choices: DatabaseServers;
    /** Null is Automatic. */
    value: string | null;
    onChange: (serverId: string | null) => void;
    disabled?: boolean;
}) {
    const automatic = choices.servers.find((server) => server.id === choices.automaticId);
    return (
        <ChoiceSelect
            value={value ?? AUTOMATIC}
            onValueChange={(next) => onChange(next === AUTOMATIC ? null : next)}
            disabled={disabled}
            triggerProps={{ id, "aria-labelledby": labelledBy, className: "w-full" }}
            options={[
                { value: AUTOMATIC, label: automatic ? `Automatic · ${automatic.name}` : "Automatic" },
                ...choices.servers.map((server) => ({
                    value: server.id,
                    label: serverLabel(server),
                    disabled: server.refusal !== null,
                })),
            ]}
        />
    );
}
