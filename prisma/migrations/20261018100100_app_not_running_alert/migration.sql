-- An App that should run has had no ready Replica for five minutes.
ALTER TYPE "AlertKind" ADD VALUE 'APP_NOT_RUNNING';
