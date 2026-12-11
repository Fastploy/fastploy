# Backup Threat Model

## Protected assets

- Database and Volume contents
- Storage Connection credentials and the Fastploy Backups parent R2 key
- Backup schedule recovery keys
- Backup and restore authorization
- Artifact integrity and retention history

## Required controls

- Organization is required on every user-facing query and mutation.
- Compute, Environment, App, Volume, Storage Connection, policy, and run ownership must
  resolve to the same Organization before execution.
- Runner tasks have resource limits and no inbound port, and bind no Volume but the one they
  read or fill. They run as the runner image's non-root user, or as root where they read or
  write a Volume's files. A restore test's throwaway database shares only the task's network
  namespace and its throwaway Volume, which the runner binds read-only.
- Storage credentials and recovery keys live only in the run's spec, sealed to its Server's
  key and opened into tmpfs, never in task payloads or logs.
- The Fastploy Backups parent key and Storage Connection keys never leave the control plane
  where a limited credential can be minted. Runs get temporary credentials without delete: a
  backup reaches only its own run's prefix, a restore or restore test only reads its policy's
  prefix. Only the worker deletes.
- A Storage Connection that can mint no limited credential (`KEY` scoping) hands a run its
  own key, which can read and delete every object in the bucket. It is accepted only for the
  runs of a Production Environment's Apps, never a preview's or another Environment's: such
  a schedule is refused when saved, a restore into such a database when asked for, and a run
  of a schedule saved before fails to start without reaching a Server. Naming a role on the
  connection (STS) removes the exception.
- Runner results are read from the end of the task's output and accepted only when the run,
  artifact, action, and object key match persisted metadata and the storage holds the part
  manifest, parts, and metadata with the reported size and SHA-256.
- Object keys contain immutable Organization and policy IDs; display names never form keys.
- Restore requires explicit confirmation. Every Database Restore, Restore rollback,
  Restore cancellation, and Volume Restore request writes Platform audit events
  (`backup.restore.start`, `backup.restore.rollback`, `backup.restore.cancel`,
  `backup.volume_restore.start`) with the acting user, Organization, target App or
  Volume, and source artifact or Restore run. A `.requested` event is written before
  anything starts; a second event records whether Fastploy accepted the request (with
  the Restore run ID) or refused it (with the reason). Restore completion is tracked on
  the Restore run, not in the audit log.
- Bucket corruption, missing parts, truncated parts, authentication failures, and WAL gaps
  fail closed.
- Recovery key loss is visible and blocks any claim that encrypted backups are recoverable.

## Explicit exclusions

- A Volume snapshot is not a database-consistency guarantee.
- A successful upload is not proof of restorability.
- Development tests do not certify public-provider availability or external penetration
  resistance.
