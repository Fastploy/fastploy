# ADR 0023: fastploy.yaml without locks, merging is the review

Status: Accepted. Amends [ADR 0015](0015-fastploy-yaml.md): its dashboard locks and Production's planning-only default.

## Problem

ADR 0015 made every field the file sets read-only in the dashboard and refused it on the server. People hit
the lock when they wanted to scale a service during an incident, try a setting before committing it, or did
not know the App came from a file at all; agents got a refusal and had to edit the file. Production planned
pushes without applying them, so a merged pull request still needed someone to apply its plan.

Neither Render nor Railway locks the dashboard. Render's Blueprints let a dashboard change stand until the
next sync overwrites it. Railway's config-as-code lets the dashboard change a setting and offers to write it
back into the file. Both treat merging to the branch as the approval.

## Decision

**Nothing is read-only; the file stays the source of truth.** Saving a field the file sets asks how to keep
the change: open a pull request that writes it to the file (the default), keep it as a temporary override, or
open a pull request that removes the key so the dashboard manages it. All three save at once.

**Overrides last until the file applies.** `StackMember.overriddenFields` lists the managed fields saved in
the dashboard. The guards that refuse changes to managed fields let overridden ones through; every writer
(dashboard, REST API, CLI) overrides explicitly first. The next apply writes the file's values and clears the
list. An override shows in the next plan as a change back to the file, so Render's behaviour is the default and
nothing drifts silently: the App marks the field "Differs from fastploy.yaml", and the Stack's page lists every
override with one action that writes them all back.

**Write-back is a pull request, never a push.** Fastploy commits the changed fastploy.yaml to a new branch with
the GitHub App's installation token and opens a pull request into the Stack's branch, so the plan check runs
on it and people review it like any change. The values come from the same mapping `fastploy pull` exports
with. The file is edited with the `yaml` Document API and only changed lines are written, so comments and
formatting survive. A per-Environment key goes to that Environment's section when other Environments follow
the same file. Without the new permissions, Fastploy links to GitHub's editor with what to change instead of
failing.

**Merging is the approval.** Every new link deploys safe plans on push, Production included. A plan that is
invalid, blocks a change, misses a secret or would delete a service still waits for someone. The plan check
says which of these merging does. Missing secrets can be set on the plan, which plans again and applies once
nothing is missing.

**Agents get the same workflow.** REST v1 has override, write-back, drift, export and secret routes, and
`fastploy pull --pr` opens the export's pull request.

## Consequences

- The GitHub App needs Contents and Pull requests write. Installations accept new permissions one by one;
  until they do, write-back falls back to GitHub's editor.
- A push to a branch that deploys on push undoes overrides that were not written back. That is the point of
  an override, and the plan names it.
- Fastploy creates branches named `fastploy/…` in customers' repositories; GitHub's auto-delete of merged
  branches removes them.
- A dashboard change to a literal in `env` writes its value into the file, as the file already held it in
  plain text. Values the parser treats as credentials are refused, as in any file.
