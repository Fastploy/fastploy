# Super test results YYYY-MM-DD

- **Fastploy release:** X.Y.Z (commit …)
- **Agent version:** X.Y.Z
- **Operator:**
- **Drill Compute IDs:**
- **Throwaway Servers:** provider, size, region (no IPs or keys here)

| Flow | Step | Result | Evidence | Notes |
| --- | --- | --- | --- | --- |
| 01 | 1 | pass / fail / skipped | link or file | |

## Measured
- **Downtime of a Volume move to another Server:** … s for … GB
- **Downtime during a Server loss:** … s
- **Control-plane recovery time (flow 07):** … min

## Failures and fixes
For each failure: what happened, the fix and its PR, and the release that passed the rerun.

## Cleanup done
- [ ] Throwaway Servers deleted at the provider
- [ ] Drill Project and Computes deleted
- [ ] Spare domain disconnected
- [ ] Scratch VM destroyed
