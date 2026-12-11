import { useState } from "react";
import { Label } from "@/web/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { RestoreDialogFrame } from "./restore-dialog-frame";
import type { RestoreIntoTarget } from "./use-backup-actions";

/** A database or Volume a Backup can restore into, in any Project, Environment or Compute. */
export type RestoreChoice = {
    /** The database's App, or the Volume. */
    id: string;
    name: string;
    place: string;
    /** The Backups it takes: those of its database engine, or of a Volume. */
    takes: string;
};

const WORDS = {
    database: {
        title: "Restore database",
        description: "This replaces the database's data. Fastploy saves a copy first, so you can undo it.",
        none: "No database of this type to restore into. Create one first.",
        choose: "Choose a database",
    },
    volume: {
        title: "Restore Volume",
        description:
            "This replaces the Volume's data. Its App stops, Fastploy saves the Volume as it is now, and the App starts on the Backup's data. Undo restore brings back everything the App wrote until it stopped.",
        none: "No Volume to restore into. Add one to an App and deploy it first.",
        choose: "Choose a Volume",
    },
};

/**
 * A logical Backup restores into its own database or any other of the same type, and a Volume Backup into its own
 * Volume or any other, such as a new one after its App was deleted or its Compute lost.
 */
export function RestoreIntoDialog({
    target,
    choices: all,
    busy,
    onClose,
    onRestore,
}: {
    target?: RestoreIntoTarget;
    choices: RestoreChoice[];
    busy: boolean;
    onClose: () => void;
    onRestore: (target: RestoreIntoTarget, id: string) => void;
}) {
    const [picked, setPicked] = useState<string>();
    const ofVolume = target?.policy.kind === "VOLUME";
    const words = ofVolume ? WORDS.volume : WORDS.database;
    const own = ofVolume ? target.policy.volumeId : target?.policy.appId;
    const choices = all.filter(({ takes }) => takes === (ofVolume ? "VOLUME" : target?.policy.databaseEngine));
    const chosen = picked ?? choices.find(({ id }) => id === own)?.id;
    const close = () => {
        setPicked(undefined);
        onClose();
    };
    return (
        <RestoreDialogFrame
            open={Boolean(target)}
            title={words.title}
            description={words.description}
            canRestore={!busy && Boolean(chosen)}
            onClose={close}
            onRestore={() => {
                if (!target || !chosen) return;
                setPicked(undefined);
                onRestore(target, chosen);
            }}
        >
            <div className="space-y-2">
                <Label htmlFor="restore-into">Restore into</Label>
                {choices.length === 0 ? (
                    <p className="text-copy-13 text-muted-foreground">{words.none}</p>
                ) : (
                    <Select value={chosen} onValueChange={setPicked}>
                        <SelectTrigger id="restore-into">
                            <SelectValue placeholder={words.choose} />
                        </SelectTrigger>
                        <SelectContent>
                            {choices.map(({ id, name, place }) => (
                                <SelectItem key={id} value={id}>
                                    {name}
                                    <span className="text-muted-foreground"> · {place}</span>
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                )}
            </div>
        </RestoreDialogFrame>
    );
}
