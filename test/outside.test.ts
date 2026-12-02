/**
 * Outside: what a program talks to beyond itself, from its code (core/outside.ts and the scanners in
 * core/extract/net-*.ts). The feature examples are checked in examples.test.ts; these are the other APIs and cases.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import ELK from 'elkjs/lib/elk.bundled.js';
import { AnalysisSession, walk } from '../src/core/analyze';
import type { CodeGraph } from '../src/core/model';
import { ParsePool } from '../src/core/pool';
import { runLayout } from '../src/webview/layout';
import { ALL_KINDS, buildTree, OUTSIDE, project } from '../src/webview/projection';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');

async function analyze(files: Record<string, string>): Promise<CodeGraph> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-outside-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  return session.analyze(walk(dir).files);
}

/** Endpoints as `role proto label conf`, wires as `from → to (api)` by qualified names. */
function summary(g: CodeGraph): { ends: string[]; wires: string[] } {
  const q = new Map<string, string>([...g.entities.map((e) => [e.id, e.qname] as [string, string]), ...(g.outside ?? []).map((e) => [e.id, e.label] as [string, string])]);
  return {
    ends: (g.outside ?? []).map((e) => `${e.role} ${e.proto ?? '-'} ${e.label} ${e.conf}`).sort(),
    wires: g.relations.filter((r) => r.kind === 'net').map((r) => `${q.get(r.from)} → ${q.get(r.to)} (${r.via})`).sort(),
  };
}

describe('outside: Python servers and clients', () => {
  it('web routes serve on the address the app runs on', async () => {
    const g = await analyze({
      'web.py': [
        'from flask import Flask',
        'app = Flask(__name__)',
        '',
        '@app.route("/items")',
        'def items():',
        '    return "[]"',
        '',
        '@app.post("/items")',
        'def add():',
        '    return "ok"',
        '',
        'if __name__ == "__main__":',
        '    app.run(host="0.0.0.0", port=5000)',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: ['server http *:5000 known'],
      wires: ['*:5000 → web (run)', '*:5000 → web.add (app.post)', '*:5000 → web.items (app.route)'],
    });
  });

  it('socketserver and asyncio servers: what comes in goes to their handlers', async () => {
    const g = await analyze({
      'srv.py': [
        'import asyncio',
        'import socketserver',
        'HOST, PORT = "0.0.0.0", 9100',
        '',
        'class Echo(socketserver.BaseRequestHandler):',
        '    def handle(self):',
        '        self.request.sendall(self.request.recv(64))',
        '',
        'def tcp():',
        '    with socketserver.TCPServer(("", 9000), Echo) as s:',
        '        s.serve_forever()',
        '',
        'async def on_client(reader, writer):',
        '    writer.write(await reader.read(64))',
        '',
        'async def streams():',
        '    await asyncio.start_server(on_client, "127.0.0.1", 9200)',
      ].join('\n'),
    });
    const s = summary(g);
    assert.deepEqual(s.ends, ['server tcp *:9000 known', 'server tcp 127.0.0.1:9200 known']);
    // one wire per function and endpoint, with each call on it among its sites
    assert.deepEqual(s.wires, [
      '*:9000 → srv.Echo.handle (socketserver.TCPServer)',
      '*:9000 → srv.tcp (socketserver.TCPServer)',
      '127.0.0.1:9200 → srv.on_client (asyncio.start_server)',
      '127.0.0.1:9200 → srv.streams (asyncio.start_server)',
    ]);
    const tcp = g.relations.find((r) => r.kind === 'net' && g.entities.find((e) => e.id === r.to)?.name === 'tcp')!;
    assert.deepEqual(tcp.sites!.map((x) => x.args![0]), ['socketserver.TCPServer', 'serve_forever']);
  });

  it('HTTP clients: a connection and its requests, a session, an f-string URL, nothing for look-alike methods', async () => {
    const g = await analyze({
      'cli.py': [
        'import http.client',
        'import requests',
        'HOST = "svc.internal"',
        '',
        'def status():',
        '    conn = http.client.HTTPSConnection("api.example.com", 8443)',
        '    conn.request("GET", "/status")',
        '    return conn.getresponse()',
        '',
        'def report(data):',
        '    s = requests.Session()',
        '    s.post(f"http://{HOST}:8080/report", json=data)',
        '',
        'class Outbox:',
        '    def send(self, m):',
        '        return m',
        '',
        'def local():',
        '    Outbox().send("x")',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: ['client http svc.internal:8080 known', 'client https api.example.com:8443 known'],
      wires: ['cli.report → svc.internal:8080 (post)', 'cli.status → api.example.com:8443 (http.client.HTTPSConnection)'],
    });
  });
});

describe('outside: C and C++', () => {
  it('a socket the code never ties to an address: its own endpoint, decided at run time', async () => {
    const g = await analyze({
      'relay.c': [
        '#include <sys/socket.h>',
        'void relay(int fd, const char *m, int n) { send(fd, m, n, 0); }',
        'int connect(int x) { return x; }',
        'int main(void) { connect(3); return 0; }',
      ].join('\n'),
    });
    // `connect(3)` is the program's own function (one argument), not the socket call
    assert.deepEqual(summary(g), { ends: ['client - ? unknown'], wires: ['relay → ? (send)'] });
  });

  it('libcurl: the URL set on a handle', async () => {
    const g = await analyze({
      'fetch.cpp': [
        '#include <curl/curl.h>',
        'static const char *kUrl = "https://data.example.org/v1/feed";',
        'void fetch() {',
        '  CURL *h = curl_easy_init();',
        '  curl_easy_setopt(h, CURLOPT_URL, kUrl);',
        '  curl_easy_perform(h);',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), { ends: ['client https data.example.org:443 known'], wires: ['fetch → data.example.org:443 (curl_easy_setopt(CURLOPT_URL))'] });
  });

  it('an address from argv, a port from a parameter given by two callers: one endpoint per address', async () => {
    const g = await analyze({
      'dial.c': [
        '#include <arpa/inet.h>',
        '#include <stdlib.h>',
        '#include <sys/socket.h>',
        'static void dial(const char *host, int port) {',
        '  int fd = socket(AF_INET, SOCK_STREAM, 0);',
        '  struct sockaddr_in a = {0};',
        '  a.sin_port = htons(port);',
        '  inet_pton(AF_INET, host, &a.sin_addr);',
        '  connect(fd, (struct sockaddr *)&a, sizeof a);',
        '}',
        'int main(int argc, char **argv) {',
        '  dial(argv[1], 80);',
        '  dial(argv[1], 443);',
        '  return 0;',
        '}',
      ].join('\n'),
    });
    const s = summary(g);
    assert.deepEqual(s.ends, ['client tcp argv[1]:443 unknown', 'client tcp argv[1]:80 unknown']);
    const ep = g.outside!.find((e) => e.label === 'argv[1]:80')!;
    assert.deepEqual(
      ep.host!.steps.map((x) => x.kind),
      ['param', 'argv'],
      'the host: dial’s parameter, given argv[1] by main',
    );
  });
});

describe('outside: addresses (every language)', () => {
  it('the socket API’s address names by their addresses; IPv6 in brackets before the port (C and Python)', async () => {
    const g = await analyze({
      'local.c': [
        '#include <arpa/inet.h>',
        '#include <netinet/in.h>',
        '#include <sys/socket.h>',
        'void report(void) {',
        '  int fd = socket(AF_INET, SOCK_DGRAM, 0);',
        '  struct sockaddr_in a = {0};',
        '  a.sin_port = htons(5353);',
        '  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);',
        '  sendto(fd, "x", 1, 0, (struct sockaddr *)&a, sizeof a);',
        '}',
        'void dial6(void) {',
        '  int fd = socket(AF_INET6, SOCK_STREAM, 0);',
        '  struct sockaddr_in6 a = {0};',
        '  a.sin6_port = htons(8443);',
        '  inet_pton(AF_INET6, "fe80::1", &a.sin6_addr);',
        '  connect(fd, (struct sockaddr *)&a, sizeof a);',
        '}',
      ].join('\n'),
      'ping.py': ['import socket', '', 'def ping():', '    s = socket.create_connection(("::1", 8080))', '    s.sendall(b"x")'].join('\n'),
    });
    assert.deepEqual(summary(g).ends, ['client tcp [::1]:8080 known', 'client tcp [fe80::1]:8443 known', 'client udp 127.0.0.1:5353 known']);
  });
});

describe('outside: on the circuit', () => {
  it('stands at the far edge, its wires straight across and drawn in their own direction', async () => {
    const dir = path.join(ROOT, 'examples', 'python', 'features', 'outside');
    const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
    const p = project(buildTree(g, 'files'), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
    const l = await runLayout(new ELK(), p, 'circuit', 'RIGHT', (s) => s.length * 7, () => '', 'full');
    const out = l.boxes.get(OUTSIDE)!;
    for (const [id, b] of l.boxes) if (!p.nodes.get(id)?.t.outside) assert.ok(b.x + b.w <= out.x, `${id} left of the Outside`);
    const net = p.edges.filter((e) => e.kind === 'net');
    assert.ok(net.some((e) => p.nodes.get(e.src)?.t.endpoint), 'some wires come in from an endpoint');
    for (const e of net) {
      const pts = l.routes.get(e.id)!;
      assert.ok(Math.max(...pts.map((q) => q.x)) <= out.x + out.w, `${e.id} not routed around the circuit`);
      // drawn from its source to its target: the first point on the source's box, the last on the target's
      const on = (q: { x: number; y: number }, id: string) => {
        const b = l.boxes.get(id)!;
        return q.x >= b.x - 1 && q.x <= b.x + b.w + 1 && q.y >= b.y - 1 && q.y <= b.y + b.h + 1;
      };
      assert.ok(on(pts[0], e.src) && on(pts[pts.length - 1], e.dst), `${e.id} drawn from ${e.src} to ${e.dst}`);
    }
  });
});
