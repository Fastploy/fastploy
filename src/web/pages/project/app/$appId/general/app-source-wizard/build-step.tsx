import {
    IconFileCode as FileCode2,
    IconFolder as Folder,
    IconLoader2 as Loader2,
    IconTrain as Train,
    IconWand as Wand,
} from "@tabler/icons-react";
import {
    type AppBuildMethod,
    appBuildMethodZodModel,
    buildMethodDescriptions,
    buildMethodLabels,
} from "@/shared/model/app-source-info.model";
import { type ChoiceTileOption, ChoiceTiles } from "@/web/components/custom/wizard";
import { IconInput } from "./source-wizard-fields";
import { defaultDockerfilePath } from "./types";

const icons = { AUTOMATIC: Wand, DOCKERFILE: FileCode2, RAILPACK: Train } satisfies Record<AppBuildMethod, unknown>;
const options: ChoiceTileOption<AppBuildMethod>[] = appBuildMethodZodModel.options.map((value) => ({
    value,
    label: buildMethodLabels[value],
    description: buildMethodDescriptions[value],
    icon: icons[value],
}));

/** How the App is built, and where in the repository: one step for both build methods. */
export function BuildStep({
    buildMethod,
    rootDirectory,
    dockerfilePath,
    isDetecting,
    missingOnBranch,
    onBuildMethodChange,
    onRootDirectoryChange,
    onDockerfilePathChange,
}: {
    buildMethod: AppBuildMethod;
    rootDirectory: string;
    dockerfilePath: string;
    isDetecting: boolean;
    /** The branch without a Dockerfile, once looking found none. */
    missingOnBranch?: string;
    onBuildMethodChange: (buildMethod: AppBuildMethod) => void;
    onRootDirectoryChange: (value: string) => void;
    onDockerfilePathChange: (value: string) => void;
}) {
    return (
        <div className="space-y-6">
            <ChoiceTiles label="Build method" options={options} value={buildMethod} onChange={onBuildMethodChange} />
            {buildMethod !== "DOCKERFILE" ? (
                <div className="space-y-2">
                    <IconInput
                        icon={Folder}
                        label="Root directory"
                        placeholder="Repository root"
                        value={rootDirectory}
                        onChange={(event) => onRootDirectoryChange(event.target.value)}
                    />
                    <p className="text-copy-13 text-muted-foreground">For monorepos, the folder that holds this App.</p>
                </div>
            ) : (
                <div className="space-y-2">
                    <IconInput
                        icon={FileCode2}
                        label="Dockerfile path"
                        placeholder={defaultDockerfilePath}
                        value={dockerfilePath}
                        disabled={isDetecting}
                        onChange={(event) => onDockerfilePathChange(event.target.value)}
                    />
                    <p className="flex items-center gap-2 text-copy-13 text-muted-foreground">
                        {isDetecting ? (
                            <>
                                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> Looking for a
                                Dockerfile…
                            </>
                        ) : missingOnBranch ? (
                            `${missingOnBranch} has no Dockerfile. Enter its path, or use Automatic build.`
                        ) : (
                            "Relative to the repository root."
                        )}
                    </p>
                </div>
            )}
        </div>
    );
}
