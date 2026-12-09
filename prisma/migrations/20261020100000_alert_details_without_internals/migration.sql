-- Alerts no longer show what Kubernetes, Longhorn or cert-manager said. Stored Alerts, which stay on the
-- Alerts page for seven days after they resolve, lose those lines and sentences too.

-- Volume at risk: the "Longhorn: …" line.
UPDATE "Alert" SET "detail" = regexp_replace("detail", E'\nLonghorn:[^\n]*', '', 'g')
WHERE "kind" = 'VOLUME_UNHEALTHY';

-- Server unhealthy: the kubelet's own messages followed the first line.
UPDATE "Alert"
SET "detail" = replace(
    split_part("detail", E'\n', 1),
    'Kubernetes on this Server stopped reporting ready, though its Agent still checks in, so it takes no Apps.',
    'The Server is up and its Agent checks in, but the service that runs Apps on it stopped responding, so it takes no Apps.'
)
WHERE "kind" = 'SERVER_UNHEALTHY';

UPDATE "Alert"
SET "detail" = replace(
    "detail",
    'but Kubernetes still reports the Server ready, so its Apps keep running.',
    'but the Server is still up and runs its Apps.'
)
WHERE "kind" = 'SERVER_OFFLINE';

-- Fastploy OS update failed: the error names Fastploy OS internals and stays on the Platform console.
UPDATE "Alert"
SET "detail" = replace(replace(replace(split_part("detail", E'\n', 1),
    'Kubernetes (k3s)', 'the service that runs Apps'),
    'storage (Longhorn)', 'Volume storage'),
    'certificates (cert-manager)', 'HTTPS certificates')
WHERE "kind" = 'OS_UPDATE_FAILED';

-- Replica, rollout and certificate Alerts: technical lines that quote the cluster or cert-manager.
UPDATE "Alert"
SET "detail" = split_part("detail", E'\n', 1)
WHERE "kind" IN ('REPLICA_CRASH_LOOP', 'REPLICA_OUT_OF_MEMORY', 'IMAGE_PULL_FAILED', 'APP_NOT_RUNNING', 'DEPLOYMENT_FAILED', 'CERTIFICATE_FAILED', 'CERTIFICATE_EXPIRING')
  AND "detail" ~ E'\n.*(probe failed|probe errored|nodes are available|rpc error|MountVolume|PersistentVolumeClaim|node was low|cert-manager|certificate request|challenge propagation|Error accepting authorization|order resource|10\\.42\\.)';
