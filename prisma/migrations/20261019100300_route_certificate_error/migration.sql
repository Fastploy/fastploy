-- What cert-manager last reported about a Route's certificate that is not issued, for Alerts that name the cause.
ALTER TABLE "Route" ADD COLUMN "certificateError" TEXT;
