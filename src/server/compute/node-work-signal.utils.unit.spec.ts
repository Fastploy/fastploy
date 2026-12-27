import { nodeWorkSignal } from "../signals/node-work.signal";
import { signalNodeWork } from "./node-work-signal.utils";

vi.mock("../signals/node-work.signal", () => ({ nodeWorkSignal: { publish: vi.fn().mockResolvedValue(undefined) } }));

it("sends the signal through PostgreSQL, so the worker delivers the Server's work now", () => {
    signalNodeWork("node-1");
    expect(nodeWorkSignal.publish).toHaveBeenCalledWith({ nodeId: "node-1" });
    signalNodeWork("node-1", ["net.config"]);
    expect(nodeWorkSignal.publish).toHaveBeenLastCalledWith({ nodeId: "node-1", kinds: ["net.config"] });
});
