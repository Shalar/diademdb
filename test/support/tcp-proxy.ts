import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";

/**
 * How the proxy treats connections:
 * - `forward`: pipe to the real database.
 * - `drop`: accept, then immediately close (looks like a server that's starting up).
 * - `stall`: accept and swallow traffic without answering (looks like a hung server).
 */
export type ProxyMode = "forward" | "drop" | "stall";

interface Pair {
  readonly client: Socket;
  readonly upstream: Socket | undefined;
}

/**
 * A TCP proxy in front of a test database, so integration tests can simulate databases that
 * appear late, drop connections or stop answering, without stopping the containers.
 */
export class TcpProxy {
  /** Connections accepted since the proxy was created. */
  public connectionCount = 0;

  private server: Server | undefined;
  private readonly pairs = new Set<Pair>();

  public constructor(
    private readonly targetHost: string,
    private readonly targetPort: number,
    private mode: ProxyMode = "forward",
  ) {}

  /** A port that was free a moment ago (bind, read, release). */
  public static async freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => {
      resolve();
    }));
    return port;
  }

  /** Starts listening on 127.0.0.1 and returns the port. */
  public async listen(port = 0): Promise<number> {
    const server = createServer((client) => {
      this.accept(client);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        resolve();
      });
    });
    return (server.address() as AddressInfo).port;
  }

  /** Changes the mode. Switching to `stall` also stops traffic on connections already open. */
  public setMode(mode: ProxyMode): void {
    this.mode = mode;
    if (mode === "stall") {
      for (const { client, upstream } of this.pairs) {
        if (upstream !== undefined) {
          client.unpipe(upstream);
          upstream.unpipe(client);
        }
        client.resume();
      }
    }
  }

  /** Stops listening and destroys every open connection. */
  public async close(): Promise<void> {
    for (const { client, upstream } of this.pairs) {
      client.destroy();
      upstream?.destroy();
    }
    this.pairs.clear();
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => {
        resolve();
      }));
    }
  }

  private accept(client: Socket): void {
    this.connectionCount += 1;
    client.on("error", () => undefined);

    if (this.mode === "drop") {
      client.destroy();
      return;
    }
    if (this.mode === "stall") {
      const pair: Pair = { client, upstream: undefined };
      this.pairs.add(pair);
      client.resume();
      client.on("close", () => this.pairs.delete(pair));
      return;
    }

    const upstream = connect(this.targetPort, this.targetHost);
    upstream.on("error", () => client.destroy());
    const pair: Pair = { client, upstream };
    this.pairs.add(pair);
    client.pipe(upstream);
    upstream.pipe(client);
    const cleanup = (): void => {
      client.destroy();
      upstream.destroy();
      this.pairs.delete(pair);
    };
    client.on("close", cleanup);
    upstream.on("close", cleanup);
  }
}
