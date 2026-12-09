# Compose import and existing Stack translation

Superseded in part by [ADR 0015](0015-fastploy-yaml.md): `COMPOSE` Stacks were converted to imports, and `Stack.configurationMode` is now `FILE` (a fastploy.yaml Stack) or `IMPORTED`. Compose import is unchanged.

New Compose imports initialize normal editable Apps. The Project canvas is the main workspace; selecting an App opens its existing settings in a side panel. Compose does not remain the source of truth after import. This removes competing settings workflows while keeping the native deployment engine.

`Stack.configurationMode` distinguishes `IMPORTED` from existing `COMPOSE` records. Existing records default to `COMPOSE`, preserving their source ownership, Git synchronization, immutable releases, and deployment history. Imported groups retain only the metadata needed for service aliases, deployment dependencies, and provenance. New releases snapshot current App settings without rematerializing them from Compose.

The importer shares validation and materialization with the existing Compose adapter. It runs in a transaction and uses an import request ID to prevent duplicate Apps on retries. Unsupported Compose semantics fail validation. Imports start no containers. Persistent volume identities survive import and subsequent deployment.

The Project deployment bar reviews saved deployment inputs. Networking retains its existing immediate application behavior. Full transactional staging, discard-all, and automatic Compose reimport merging are outside this change.

See [Compose deployment](../compose-deployment.md) for the workflow and compatibility boundaries.
