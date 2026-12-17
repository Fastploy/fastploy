import {
    IconBrandGithubFilled as GithubIcon,
    IconBrandGit as GitIcon,
    IconPackageFilled as ImageIcon,
} from "@tabler/icons-react";

import { type ChoiceTileOption, ChoiceTiles } from "@/web/components/custom/wizard";
import type { SourceType } from "./types";

export function SourceTypeStep({
    value,
    canUseGitSources,
    onChange,
}: {
    value: SourceType;
    canUseGitSources: boolean;
    onChange: (sourceType: SourceType) => void;
}) {
    const options: ChoiceTileOption<SourceType>[] = [
        {
            value: "GITHUB",
            label: "GitHub",
            description: "Select a repository through the connected GitHub App.",
            icon: GithubIcon,
            disabled: !canUseGitSources,
        },
        {
            value: "GIT",
            label: "Git HTTPS",
            description: "Clone a Git repository over HTTPS.",
            icon: GitIcon,
            disabled: !canUseGitSources,
        },
        {
            value: "GIT_SSH",
            label: "Git SSH",
            description: "Use a deploy key for SSH repository access.",
            icon: GitIcon,
            disabled: !canUseGitSources,
        },
        {
            value: "CONTAINER",
            label: "Container image",
            description: "Deploy an existing image from a registry.",
            icon: ImageIcon,
        },
    ];

    return <ChoiceTiles label="Source" options={options} value={value} onChange={onChange} />;
}
