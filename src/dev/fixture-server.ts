// A tiny local HTTP server with predictable routes. Used ONLY by tests and the demo,
// so we never depend on the real internet. Not part of the deployed product.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FixtureServer {
  baseUrl: string;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: string, contentType = "text/plain") {
  res.writeHead(status, { "content-type": contentType });
  res.end(body);
}

function redirect(res: ServerResponse, location: string) {
  res.writeHead(302, { location });
  res.end();
}

function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://fixture.local");
  switch (url.pathname) {
    case "/ok":
      return send(res, 200, "ok");
    case "/slow": {
      const delay = Number(url.searchParams.get("ms") ?? 1500);
      setTimeout(() => send(res, 200, "slow ok"), delay);
      return;
    }
    case "/json":
      return send(res, 200, JSON.stringify({ status: "up", version: "1.2.3", data: { count: 3, items: [{ id: "a1" }] } }), "application/json");
    case "/echo-host":
      // Shows which Host header arrived (DNS pinning must keep the original host name).
      return send(res, 200, JSON.stringify({ host: req.headers.host ?? null }), "application/json");
    case "/error":
      return send(res, 500, "internal server error");
    case "/auth":
      // Like a protected API: 401 unless an Authorization header is sent.
      return req.headers.authorization ? send(res, 200, "welcome") : send(res, 401, "unauthorized");
    case "/big":
      return send(res, 200, "x".repeat(2 * 1024 * 1024)); // 2 MB, over the 1 MB limit
    case "/big-stream":
      // 2 MB with no content-length header, to prove the limit also works while streaming.
      res.writeHead(200, { "content-type": "text/plain" });
      for (let i = 0; i < 32; i++) res.write("y".repeat(64 * 1024));
      res.end();
      return;
    case "/redirect-ok":
      return redirect(res, "/ok");
    case "/redirect-private":
      return redirect(res, "http://169.254.169.254/latest/meta-data/");
    case "/redirect-loop":
      return redirect(res, "/redirect-loop");
    default:
      return send(res, 404, "not found");
  }
}

/** Starts the server on 127.0.0.1 with a random free port. */
export async function startFixtureServer(): Promise<FixtureServer> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections(); // drop slow requests still waiting
        server.close(() => resolve());
      }),
  };
}
