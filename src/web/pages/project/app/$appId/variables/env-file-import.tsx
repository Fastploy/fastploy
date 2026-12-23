import { IconFileUploadFilled } from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { type DotenvEntry, parseDotenv } from "@/shared/utils/dotenv.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { parseEnvironmentVariableNames } from "@/web/components/custom/environment-variable-editor.utils";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import FullLoadingSpinner from "@/web/components/ui/full-loading-spinner";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";

/**
 * Imports the variables of a `.env` file in the App's repository into the unsaved text: a name the text has gets the
 * file's value, the rest are added. Nothing is saved until the card is.
 */
export function EnvFileImport({
    appId,
    branch,
    current,
    onImport,
}: {
    appId: string;
    branch?: string | null;
    /** The text being edited, so the preview can say which names it replaces. */
    current: string;
    onImport: (entries: DotenvEntry[]) => void;
}) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(true)}>
                <IconFileUploadFilled /> Import .env
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent size="md">
                    <DialogHeader>
                        <DialogTitle>Import a .env file</DialogTitle>
                        <DialogDescription>
                            From the repository{branch ? ` on ${branch}` : ""}. Review the variables before you save
                            them.
                        </DialogDescription>
                    </DialogHeader>
                    {open && (
                        <EnvFileChoice
                            appId={appId}
                            current={current}
                            onCancel={() => setOpen(false)}
                            onImport={(entries) => {
                                onImport(entries);
                                setOpen(false);
                            }}
                        />
                    )}
                </DialogContent>
            </Dialog>
        </>
    );
}

function EnvFileChoice({
    appId,
    current,
    onCancel,
    onImport,
}: {
    appId: string;
    current: string;
    onCancel: () => void;
    onImport: (entries: DotenvEntry[]) => void;
}) {
    // A committed .env file may hold credentials: read each time the dialog opens, and not kept once it closes.
    const files = useApiQuery(appContracts.readAppEnvFiles, { params: { appId } }, { gcTime: 0, staleTime: 0 });
    const [chosen, setChosen] = useState<string>();
    const file = files.data?.find(({ path }) => path === chosen) ?? files.data?.[0];
    const entries = file ? parseDotenv(file.content) : [];

    return (
        <>
            <DialogBody className="space-y-4">
                {files.isLoadingError && (
                    <ErrorBlock presentation={presentFailure(files.error)} onRetry={files.refetch} />
                )}
                {files.isPending && <FullLoadingSpinner />}
                {files.data && (
                    <EnvFileBody
                        paths={files.data.map(({ path }) => path)}
                        chosen={file?.path}
                        onChoose={setChosen}
                        entries={entries}
                        present={new Set(parseEnvironmentVariableNames(current))}
                    />
                )}
            </DialogBody>
            <DialogFooter>
                <Button type="button" variant="outline" onClick={onCancel}>
                    Cancel
                </Button>
                <Button type="button" disabled={entries.length === 0} onClick={() => onImport(entries)}>
                    Import {entries.length} {entries.length === 1 ? "variable" : "variables"}
                </Button>
            </DialogFooter>
        </>
    );
}

function EnvFileBody({
    paths,
    chosen,
    onChoose,
    entries,
    present,
}: {
    paths: string[];
    chosen?: string;
    onChoose: (path: string) => void;
    entries: DotenvEntry[];
    present: ReadonlySet<string>;
}) {
    if (paths.length === 0)
        return (
            <EmptyState
                size="sm"
                title="No .env files"
                description="The repository has no .env, .env.example or similar file in its root or the App's folder."
            />
        );
    return (
        <>
            <Select value={chosen} onValueChange={onChoose}>
                <SelectTrigger aria-label="File">
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    {paths.map((path) => (
                        <SelectItem key={path} value={path} className="font-mono">
                            {path}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
            {entries.length === 0 ? (
                <p className="text-copy-13 text-muted-foreground">This file sets no variables.</p>
            ) : (
                <ul aria-label="Variables to import" className="divide-y rounded-lg border">
                    {entries.map(({ name }) => (
                        <li key={name} className="flex items-center justify-between gap-3 px-3 py-2">
                            <span className="truncate font-mono text-copy-13">{name}</span>
                            <span className="shrink-0 text-label-12 text-muted-foreground">
                                {present.has(name) ? "Replaces the current value" : "New"}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </>
    );
}
