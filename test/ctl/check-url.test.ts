import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer as httpServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import { createServer as httpsServer } from "node:https";
import { createServer as tcpServer, type AddressInfo, type LookupFunction, type Server as TcpServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { chooseHost, sanitize, type UrlCheckNet } from "../../tools/ctl/check-url.js";
import { sandbox, type Sandbox } from "./cli-helpers.js";
import { tmp } from "./helpers.js";

// Synthetic names, local servers and an injected resolver: no name leaves this machine.

const HEALTH = JSON.stringify({ status: "ok", timestamp: "2026-01-01T00:00:00.000Z" });
const HOST = "ann.example.test";

const servers: TcpServer[] = [];
const sockets = new Set<Socket>();
async function listen(server: TcpServer | Server): Promise<number> {
  server.on("connection", (s: Socket) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}
afterEach(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

let looked: string[] = [];
const toLoopback: LookupFunction = (hostname, options, callback) => {
  looked.push(hostname);
  if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
};
const noSuchName: LookupFunction = (_hostname, _options, callback) =>
  callback(Object.assign(new Error("not found"), { code: "ENOTFOUND" }), "", 4);

const answer = (status: number, body = "", headers: Record<string, string> = {}): RequestListener => (_req, res) => {
  res.writeHead(status, headers);
  res.end(body);
};

async function person(hostnames: string[] = [HOST]): Promise<Sandbox> {
  looked = [];
  const s = await sandbox();
  expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
  expect((await s.run(["add", "ann", "--shared", ...(hostnames.length ? ["--hostnames", hostnames.join(",")] : [])])).code).toBe(0);
  return s;
}

const check = async (port: number, args: string[] = ["--http"], net: UrlCheckNet = {}, s?: Sandbox) =>
  (s ?? (await person())).run(["check-url", "ann", "--port", String(port), ...args], { urlCheck: { lookup: toLoopback, ...net } });

const result = (out: string) => out.split("\n")[1]?.split(":")[0];

describe("what the answer means", () => {
  it("passes on a Paseo health answer, sending no credential or cookie and leaving the config alone", async () => {
    const seen: { url?: string | undefined; method?: string | undefined; headers: IncomingHttpHeaders }[] = [];
    const port = await listen(httpServer((req, res) => {
      seen.push({ url: req.url, method: req.method, headers: req.headers });
      answer(200, HEALTH)(req, res);
    }));
    const s = await person();
    const before = await readFile(s.configFile, "utf8");
    const r = await check(port, ["--http"], {}, s);
    expect([r.code, result(r.out)]).toEqual([0, "PASS reachable"]);
    expect(r.out).toContain(`GET http://${HOST}:${port}/api/health`);
    expect(looked).toEqual([HOST]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "GET", url: "/api/health" });
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual(["accept", "connection", "host", "user-agent"]);
    expect(seen[0]?.headers.host).toBe(`${HOST}:${port}`);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });

  it.each([
    ["FAIL invalid-host", 403, '{"error":"Invalid Host header"}'],
    ["FAIL other-answer", 403, '{"error":"Forbidden"}'],
    ["FAIL other-answer", 401, "sign in"],
    ["FAIL other-answer", 502, "<html>bad gateway</html>"],
    ["FAIL other-answer", 200, "<html>welcome</html>"],
    ["FAIL other-answer", 200, '{"status":"ok"}'],
    ["FAIL other-answer", 404, ""],
  ])("says %s for HTTP %i %j", async (expected, status, body) => {
    const r = await check(await listen(httpServer(answer(status, body))));
    expect([r.code, result(r.out)]).toEqual([1, expected]);
    expect(r.out).toContain(expected.includes("other") ? `HTTP ${status}` : "403");
  });

  it("reports a redirect without following it, and drops the query and user info from the target", async () => {
    let hits = 0;
    const port = await listen(httpServer((req, res) => {
      hits++;
      answer(302, "", { location: "http://user:synthetic@login.example.test/sso?state=synthetic#frag" })(req, res);
    }));
    const r = await check(port);
    expect([r.code, result(r.out)]).toEqual([1, "FAIL redirect"]);
    expect(r.out).toContain("HTTP 302 to http://login.example.test/sso (not followed)");
    expect(r.out).not.toContain("synthetic");
    expect(looked).toEqual([HOST]);
    expect(hits).toBe(1);
  });

  it("reports a DNS failure", async () => {
    const r = await check(1, ["--http"], { lookup: noSuchName });
    expect([r.code, result(r.out)]).toEqual([1, "FAIL dns-failure"]);
    expect(r.out).toContain("ENOTFOUND");
  });

  it("reports a refused connection", async () => {
    const closed = tcpServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    const r = await check(port);
    expect([r.code, result(r.out)]).toEqual([1, "FAIL no-connection"]);
    expect(r.out).toContain("ECONNREFUSED");
  });

  it("times out on a server that says nothing, and on one that drips", async () => {
    const silent = await check(await listen(tcpServer(() => undefined)), ["--http"], { timeoutMs: 200 });
    expect([silent.code, result(silent.out)]).toEqual([1, "FAIL timeout"]);
    expect(silent.out).toContain("waiting for the answer");

    let drip: NodeJS.Timeout | undefined;
    const port = await listen(httpServer((_req, res) => {
      res.writeHead(200);
      drip = setInterval(() => res.write("."), 20);
      res.on("close", () => clearInterval(drip));
    }));
    const slow = await check(port, ["--http"], { timeoutMs: 200 });
    expect([slow.code, result(slow.out)]).toEqual([1, "FAIL timeout"]);
  });

  it("stops reading a large answer", async () => {
    // Never ends: only the size cap can finish this before the 10 s default deadline.
    const port = await listen(httpServer((_req, res) => {
      res.writeHead(200);
      res.write("x".repeat(10_000));
    }));
    const r = await check(port);
    expect([r.code, result(r.out)]).toEqual([1, "FAIL other-answer"]);
    expect(r.out).toContain("over 4096 bytes");
    expect(r.out.length).toBeLessThan(800);
  });

  it("prints remote text only sanitized", async () => {
    const hostile = "\u001b[2J\u001b]0;title\u0007\r\nPASS reachable: ok \u009b31m \u202e";
    const r = await check(await listen(httpServer(answer(500, hostile))));
    expect(r.code).toBe(1);
    expect(r.out.split("\n")).toHaveLength(3);
    expect(r.out).toMatch(/^[\x20-\x7e\n]*$/);
  });

  it("reports something that is not HTTP", async () => {
    const r = await check(await listen(tcpServer((s) => s.end("SSH-2.0-synthetic\r\n"))));
    expect([r.code, result(r.out)]).toEqual([1, "FAIL other-answer"]);
    expect(r.out).not.toContain("SSH-2.0");
  });
});

describe("TLS", () => {
  let key = "";
  let cert = "";
  beforeAll(async () => {
    // A throwaway self-signed certificate made now, so no private key is kept in the repository.
    const dir = await tmp();
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`, "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
    key = await readFile(join(dir, "key.pem"), "utf8");
    cert = await readFile(join(dir, "cert.pem"), "utf8");
  });
  const serve = () => listen(httpsServer({ key, cert }, answer(200, HEALTH)));

  it("passes over https when the certificate is trusted and names the host", async () => {
    const r = await check(await serve(), [], { ca: cert });
    expect([r.code, result(r.out)]).toEqual([0, "PASS reachable"]);
    expect(r.out).toContain(`GET https://${HOST}:`);
  });

  it("fails for an untrusted certificate", async () => {
    const r = await check(await serve(), []);
    expect([r.code, result(r.out)]).toEqual([1, "FAIL tls-failure"]);
    expect(r.out).toContain("DEPTH_ZERO_SELF_SIGNED_CERT");
  });

  it("fails for a certificate that names another host, without quoting the certificate", async () => {
    const s = await person(["other.example.test"]);
    const r = await check(await serve(), [], { ca: cert }, s);
    expect([r.code, result(r.out)]).toEqual([1, "FAIL tls-failure"]);
    expect(r.out).toContain("ERR_TLS_CERT_ALTNAME_INVALID");
    expect(r.out).not.toContain(HOST);
  });

  it("fails when the port speaks plain HTTP", async () => {
    const r = await check(await listen(httpServer(answer(200, HEALTH))), []);
    expect([r.code, result(r.out)]).toEqual([1, "FAIL tls-failure"]);
  });
});

describe("which host may be asked", () => {
  it.each([
    [[HOST], undefined, HOST],
    [[HOST, "b.example.test"], "b.example.test", "b.example.test"],
    [[".example.test"], "x.y.example.test", "x.y.example.test"],
    [[".example.test"], "example.test", "example.test"],
  ])("allows %j with --host %s", (hostnames, asked, expected) => {
    expect(chooseHost("ann", hostnames, asked)).toBe(expected);
  });

  it.each([
    [[], undefined],
    [[".example.test"], undefined],
    [[HOST, "b.example.test"], undefined],
    [[HOST, ".example.test"], undefined],
    [[HOST], "b.example.test"],
    [[HOST], `x.${HOST}`],
    [[".example.test"], "badexample.test"],
    [[".example.test"], "example.test.other.invalid"],
    [[".example.test"], ".example.test"],
    [[".example.test"], "other.invalid/.example.test"],
    [[".example.test"], "other.invalid#.example.test"],
    [[".example.test"], "user@ann.example.test"],
    [[".example.test"], "ann.example.test:8443"],
    [[HOST], HOST.toUpperCase()],
    [[HOST], ""],
  ])("refuses %j with --host %s", (hostnames, asked) => {
    expect(() => chooseHost("ann", hostnames, asked)).toThrow();
  });

  it("exits 2 and sends nothing for a refused host, person or port", async () => {
    const s = await person();
    const run = (args: string[]) => s.run(["check-url", ...args], { urlCheck: { lookup: toLoopback } });
    for (const args of [["ann", "--host", "other.example.test"], ["nobody"], [], ["ann", "--port", "0"], ["ann", "--port", "65536"], ["ann", "--port", "4e2"], ["ann", "--host", "a\u001b[2J"]]) {
      const r = await run(args);
      expect([args, r.code]).toEqual([args, 2]);
      expect(r.err).not.toContain("\u001b");
    }
    expect(looked).toEqual([]);
  });

  it("sanitize keeps printable ASCII on one short line", () => {
    expect(sanitize("a\tb\nc\u0000d\u00e9")).toBe("a b c?d?");
    expect(sanitize("x".repeat(500))).toHaveLength(123);
  });
});
