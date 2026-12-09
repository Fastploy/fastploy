import { v1Contracts } from "@/shared/contracts/v1";
import { api } from "../api";
import { type Command, text } from "../command";
import { CliError } from "../errors";
import { linkedStack } from "../workspace";
import { ENVIRONMENT_OPTION, linkedService } from "./logs";

const OPEN = new Set(["PENDING", "BUILDING", "DEPLOYING"]);

export const deployCancel: Command = {
    name: "deploy cancel",
    changes: true,
    summary:
        "Cancel the Environment's running deployment, or with a service, that service's: what has not rolled out never does, and what is rolling out goes back to the version that ran before",
    usage: "[service]",
    options: ENVIRONMENT_OPTION.options,
    help: ENVIRONMENT_OPTION.help,
    async run(context, input) {
        if (input.positionals[0]) {
            const { client, service } = await linkedService(context, input);
            const history = await client.call(v1Contracts.listDeployments, { params: { appId: service.appId } });
            const running = history.find(({ status }) => OPEN.has(status));
            if (!running) throw new CliError(`${service.name} has no deployment in progress.`, "not_found");
            await client.call(v1Contracts.cancelDeployment, {
                params: { appId: service.appId, deploymentId: running.deploymentId },
            });
            return {
                data: { service: service.name, deploymentId: running.deploymentId, status: "CANCELLED" },
                text: `Cancelled the deployment of ${service.name}. The version that ran before keeps running.`,
            };
        }
        const client = api(context);
        const { stack } = await linkedStack(context, client, text(input, "environment"));
        const { stackDeploymentId } = await client.call(v1Contracts.cancelStackDeployment, {
            params: { stackId: stack.id },
        });
        return {
            data: { stackDeploymentId, status: "CANCELLED" },
            text: `Cancelled the deployment of ${stack.environment.name}. Services keep the version that ran before.`,
        };
    },
};
