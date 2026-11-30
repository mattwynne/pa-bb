import { defineRpcContract } from "@get-bb/plugin-sdk";
import { deliveryInput, deliveryResult } from "./delivery.ts";

export const deliveryContract = defineRpcContract({
  checkDelivery: { input: deliveryInput, output: deliveryResult },
});
