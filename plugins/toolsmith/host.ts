import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { deliveryContract } from "./delivery-contract.ts";
import { checkDelivery } from "./delivery.ts";

export default experimental_defineHostEntry({
  contract: deliveryContract,
  handlers: {
    checkDelivery: (input, { signal }) => checkDelivery(input, signal),
  },
});
