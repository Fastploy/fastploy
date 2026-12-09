// Preloaded into the worker process under test with `node --import`: the worker never loads Socket.IO, which only
// the API serves. Live changes reach the browser through PostgreSQL instead
// (`fastploy_live_change`), so a module of the worker that resolves socket.io ends the worker, and the suite fails.
import { registerHooks } from "node:module";

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "socket.io" || specifier.startsWith("socket.io/"))
            throw new Error(`The worker loaded ${specifier}; only the API process serves Socket.IO.`);
        return nextResolve(specifier, context);
    },
});
