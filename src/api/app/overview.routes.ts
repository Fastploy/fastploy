import { bind } from "@/api/bind";
import overviewService from "@/server/overview/overview.service";
import { overviewContracts } from "@/shared/contracts/app/overview";

export const overviewRoutes = [
    bind(overviewContracts.getOverview, ({ identity: { session } }) => overviewService.read(session)),
];
