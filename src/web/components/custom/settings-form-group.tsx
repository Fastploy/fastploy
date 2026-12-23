import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { toast } from "sonner";
import { describeSaved, type SavedDescription } from "@/shared/settings/field-behaviour";
import { Button } from "@/web/components/ui/button";
import { Spinner } from "@/web/components/ui/spinner";
import { ChangeGroupContext, useChangeGroup } from "@/web/lib/api/change-group";
import { UNSAVED_ATTRIBUTE } from "./settings-form-group.utils";

/** What a card saved: its toast, and how many changes it saved, which the toast's second line may count. */
export type SavedNotice = {
    title: string;
    description?: SavedDescription;
    action?: { label: string; onClick: () => void };
    changes: number;
};

/** One settings card in a group: how many fields it changed, and how it saves or drops them. */
type Member = {
    dirty: number;
    /** Saves the card's form; the notice when it saved, nothing when validation or the server refused. */
    submit: () => Promise<SavedNotice | undefined>;
    discard: () => void;
};

type GroupApi = { set: (id: string, member: Member | undefined) => void; save: () => void };

const GroupContext = createContext<GroupApi | null>(null);

/** The group a settings card saves with, or null for a card that saves on its own. */
export const useSettingsFormGroup = () => useContext(GroupContext);

/** One toast for a save: the card's own when one card saved, else one for all of them. */
function toastSaved(notices: SavedNotice[]) {
    const [first] = notices;
    if (!first) return;
    if (notices.length === 1) {
        toast.success(first.title, {
            description: describeSaved(first.description, first.changes),
            action: first.action,
        });
        return;
    }
    toast.success("Changes saved", {
        description: combinedDescription(notices),
        action: notices.find(({ action }) => action)?.action,
    });
}

/**
 * A counted line, such as deploying to apply the changes, counts only the cards that count theirs: a card whose
 * changes apply at once has none waiting.
 */
function combinedDescription(notices: SavedNotice[]) {
    const counted = notices.filter(({ description }) => typeof description === "function");
    const [first] = counted;
    if (first)
        return describeSaved(
            first.description,
            counted.reduce((sum, notice) => sum + notice.changes, 0),
        );
    return describeSaved(notices.find(({ description }) => description)?.description, 0);
}

function dirtyMembers(members: Map<string, Member>) {
    return [...members.values()].filter((member) => member.dirty > 0);
}

const unsavedChangesLabel = (count: number) => (count === 1 ? "1 unsaved change" : `${count} unsaved changes`);

/**
 * One form across a tab's settings cards: every card inside registers its changes, and one bar at the
 * bottom saves or discards them together, reading again what they changed once. The bar shows only while something
 * changed.
 */
export function SettingsFormGroup({
    onDirtyChange,
    children,
}: {
    /** The number of changed fields, for a marker outside the group such as its tab. */
    onDirtyChange?: (count: number) => void;
    children: ReactNode;
}) {
    const members = useRef(new Map<string, Member>());
    const container = useRef<HTMLDivElement>(null);
    const [dirty, setDirty] = useState(0);
    const [saving, setSaving] = useState(false);
    // Bumped by a save that left errors; the effect below scrolls to the first once they render.
    const [failedSaves, setFailedSaves] = useState(0);
    const onDirtyChangeRef = useRef(onDirtyChange);
    const reportedDirty = useRef(0);
    const changes = useChangeGroup();
    useLayoutEffect(() => {
        onDirtyChangeRef.current = onDirtyChange;
    });

    // Reads only refs and state setters, so the group's API below stays one object for the cards.
    const save = useCallback(async () => {
        setSaving(true);
        const notices: SavedNotice[] = [];
        let failed = false;
        try {
            await changes.run(async () => {
                for (const member of dirtyMembers(members.current)) {
                    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- cards may save the same App, so each save runs after the last one and reads what it wrote
                    const notice = await member.submit();
                    if (notice) notices.push(notice);
                    else failed = true;
                }
            });
        } finally {
            setSaving(false);
        }
        toastSaved(notices);
        if (failed) setFailedSaves((count) => count + 1);
    }, [changes]);

    const api = useMemo<GroupApi>(
        () => ({
            set: (id, member) => {
                if (member) members.current.set(id, member);
                else members.current.delete(id);
                const total = [...members.current.values()].reduce((sum, item) => sum + item.dirty, 0);
                setDirty(total);
                // Cards register on every render; the marker outside hears only a changed count.
                if (total === reportedDirty.current) return;
                reportedDirty.current = total;
                onDirtyChangeRef.current?.(total);
            },
            save: () => void save(),
        }),
        [save],
    );
    useUnloadWarning(dirty > 0);
    useEffect(() => {
        if (failedSaves === 0) return;
        container.current
            ?.querySelector('[aria-invalid="true"], [data-settings-error]')
            ?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, [failedSaves]);

    return (
        <GroupContext.Provider value={api}>
            <div ref={container}>
                <ChangeGroupContext.Provider value={changes}>{children}</ChangeGroupContext.Provider>
                {dirty > 0 && (
                    <div
                        {...{ [UNSAVED_ATTRIBUTE]: "" }}
                        className="sticky bottom-4 z-raised mt-6 flex items-center gap-2 rounded-lg border bg-background py-2 pr-2 pl-4 shadow-lg animate-in fade-in-0 duration-fast"
                    >
                        <span role="status" className="mr-auto text-copy-13 text-muted-foreground tabular-nums">
                            {unsavedChangesLabel(dirty)}
                        </span>
                        <Button
                            type="button"
                            variant="ghost"
                            disabled={saving}
                            onClick={() => {
                                for (const member of dirtyMembers(members.current)) member.discard();
                            }}
                        >
                            Discard
                        </Button>
                        <Button type="button" disabled={saving} onClick={() => void save()}>
                            {saving && <Spinner />}
                            Save
                        </Button>
                    </div>
                )}
            </div>
        </GroupContext.Provider>
    );
}

/** The browser's own "Leave site?" prompt while changes are unsaved. */
function useUnloadWarning(active: boolean) {
    useEffect(() => {
        if (!active) return;
        const warn = (event: BeforeUnloadEvent) => event.preventDefault();
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [active]);
}
