import { setTimeout as sleep } from "node:timers/promises";

/** Node resource types that mean an outbound connection is open or in progress. */
const NETWORK_RESOURCES = new Set(["TCPSocketWrap", "TCPWrap", "ConnectWrap", "GetAddrInfoReqWrap", "TLSWrap"]);

/** Number of open or pending network handles in this process right now. */
export function networkHandleCount(): number {
  return process.getActiveResourcesInfo().filter((resource) => NETWORK_RESOURCES.has(resource)).length;
}

/**
 * Waits up to `timeoutMs` for the number of network handles to fall back to `baseline`, and
 * returns the final count. Sockets close asynchronously after `orm.close()`, so a count taken
 * immediately afterwards over-reports.
 */
export async function settledNetworkHandleCount(baseline: number, timeoutMs = 2_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let count = networkHandleCount();
  while (count > baseline && Date.now() < deadline) {
    await sleep(25);
    count = networkHandleCount();
  }
  return count;
}
