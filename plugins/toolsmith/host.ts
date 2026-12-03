import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { deliveryContract } from "./delivery-contract.ts";
import { checkDelivery } from "./delivery.ts";
import { inspectWorktree } from "./worktree.ts";

export default experimental_defineHostEntry({
  contract: deliveryContract,
  handlers: {
    checkDelivery: (input, { signal }) => checkDelivery(input, signal),
    inspectWorktree: (input, { signal }) => inspectWorktree(input, signal),
  },
});
