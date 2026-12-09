-- AppPortExposure.externalPort becomes publicPort: the number Fastploy assigns or the user asks for, from 1024 to
-- 65535, no longer a Kubernetes NodePort (ADR 0034 decision 5, plan RT-39).
ALTER TABLE "AppPortExposure" RENAME COLUMN "externalPort" TO "publicPort";

ALTER INDEX "AppPortExposure_computeId_externalPort_protocol_key" RENAME TO "AppPortExposure_computeId_publicPort_protocol_key";
