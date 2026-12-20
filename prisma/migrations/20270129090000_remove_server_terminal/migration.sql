-- Drop the Server terminal's session records and the policy switch that allowed it.
DROP TABLE "ServerTerminalSession";

ALTER TABLE "ComputeSecurityPolicy" DROP COLUMN "terminalEnabled";
