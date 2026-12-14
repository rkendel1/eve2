import { createServer } from "node:http";

/**
 * The application the agent acts on. It owns its records: the harness verifies outcomes by
 * reading them here, never from what the agent or the voice model says.
 *
 * `mode` shapes the next create: `ok`, `fail` (500, nothing recorded), `slow` (records after
 * `delayMs`), or `commit-then-hang` (records, then never answers, so the caller can't know).
 */
export async function startLedger() {
  const invoices = [];
  const requests = [];
  let mode = { kind: "ok", delayMs: 0 };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://ledger");
    if (request.method === "GET" && url.pathname === "/invoices") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(invoices));
      return;
    }
    if (request.method !== "POST" || url.pathname !== "/invoices") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 16_384) return void response.writeHead(413).end();
    }
    const key = request.headers["idempotency-key"];
    const at = Date.now();
    requests.push({ at, key, mode: mode.kind });
    const existing = invoices.find((invoice) => invoice.key === key);
    if (existing) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(existing));
      return;
    }
    const record = () => {
      const { customer, amount } = JSON.parse(body);
      const invoice = { id: `inv_${invoices.length + 1}`, key, customer, amount, at: Date.now() };
      invoices.push(invoice);
      return invoice;
    };
    if (mode.kind === "fail") {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "The ledger is unavailable." }));
      return;
    }
    if (mode.kind === "commit-then-hang") {
      record();
      return;
    }
    if (mode.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, mode.delayMs));
    const invoice = record();
    response.writeHead(201, { "content-type": "application/json" });
    response.end(JSON.stringify(invoice));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    invoices: () => [...invoices],
    requests: () => [...requests],
    setMode(next) {
      mode = { delayMs: 0, ...next };
    },
    reset() {
      invoices.length = 0;
      requests.length = 0;
      mode = { kind: "ok", delayMs: 0 };
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
