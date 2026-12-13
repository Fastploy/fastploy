import type { KeyboardEvent } from "react";
import type { GitHubRepositoryViewModel } from "@/shared/model/github-app.model";

/** What a repository or image pick does after adding its App: deploy it, or open its Variables first. */
export type QuickNext = "deploy" | "variables";

/** ⌘Enter, or Ctrl+Enter, presses the selected row's "Add variables first" instead of the row. */
export function pressVariablesFirst(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    const button = event.currentTarget.querySelector<HTMLButtonElement>(
        '[cmdk-item][aria-selected="true"] [data-alternate]',
    );
    if (!button) return;
    // cmdk skips its own Enter once this is handled.
    event.preventDefault();
    button.click();
}

/** What the New menu's `busy` holds while one branch's App is being added. */
export const branchBusyKey = (repository: Pick<GitHubRepositoryViewModel, "id">, branch: string) =>
    `github:${repository.id}:${branch}`;
