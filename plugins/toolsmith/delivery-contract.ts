import { defineRpcContract } from "@get-bb/plugin-sdk";
import { deliveryInput, deliveryResult } from "./delivery.ts";
import { worktreeInput, worktreeResult } from "./worktree.ts";

export const deliveryContract = defineRpcContract({
  checkDelivery: { input: deliveryInput, output: deliveryResult },
  inspectWorktree: { input: worktreeInput, output: worktreeResult },
});
