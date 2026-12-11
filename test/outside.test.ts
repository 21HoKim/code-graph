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

/** Endpoints as `role proto label conf` (a file's: `file access path conf`), wires as `from → to (api)` by qualified names. */
function summary(g: CodeGraph): { ends: string[]; wires: string[] } {
  const q = new Map<string, string>([...g.entities.map((e) => [e.id, e.qname] as [string, string]), ...(g.outside ?? []).map((e) => [e.id, e.label] as [string, string])]);
  return {
    ends: (g.outside ?? []).map((e) => `${e.role} ${e.role === 'file' ? e.access : (e.proto ?? '-')} ${e.label} ${e.conf}`).sort(),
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

describe('outside: Boost.Asio and Beast (C++)', () => {
  it('a Beast client: an address resolved, the stream connected, HTTP written and read on it', async () => {
    const g = await analyze({
      'get.cpp': [
        '#include <boost/asio/ip/tcp.hpp>',
        '#include <boost/beast/http.hpp>',
        'namespace net = boost::asio;',
        'namespace beast = boost::beast;',
        'namespace http = beast::http;',
        'using tcp = net::ip::tcp;',
        'int main(int argc, char** argv) {',
        '  auto const host = argv[1];',
        '  net::io_context ioc;',
        '  tcp::resolver resolver(ioc);',
        '  beast::tcp_stream stream(ioc);',
        '  auto const results = resolver.resolve(host, "8080");',
        '  stream.connect(results);',
        '  http::request<http::string_body> req{http::verb::get, "/", 11};',
        '  http::write(stream, req);',
        '  beast::flat_buffer buffer;',
        '  http::response<http::string_body> res;',
        '  http::read(stream, buffer, res);',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), { ends: ['client http argv[1]:8080 unknown'], wires: ['argv[1]:8080 → main (read)', 'main → argv[1]:8080 (connect)'] });
  });

  it('an Asio server: an acceptor bound to a port from argv, each connection accepted into a session', async () => {
    const g = await analyze({
      'echo.cpp': [
        '#include <asio.hpp>',
        '#include <cstdlib>',
        '#include <memory>',
        'using asio::ip::tcp;',
        'class session : public std::enable_shared_from_this<session> {',
        ' public:',
        '  explicit session(tcp::socket socket) : socket_(std::move(socket)) {}',
        '  void start() { do_read(); }',
        ' private:',
        '  void do_read() { socket_.async_read_some(asio::buffer(data_), [this](std::error_code ec, std::size_t n) { if (!ec) do_write(n); }); }',
        '  void do_write(std::size_t n) { asio::async_write(socket_, asio::buffer(data_, n), [this](std::error_code ec, std::size_t) { if (!ec) do_read(); }); }',
        '  tcp::socket socket_;',
        '  char data_[1024];',
        '};',
        'class server {',
        ' public:',
        '  server(asio::io_context& io, short port) : acceptor_(io, tcp::endpoint(tcp::v4(), port)) { do_accept(); }',
        ' private:',
        '  void do_accept() {',
        '    acceptor_.async_accept([this](std::error_code ec, tcp::socket socket) {',
        '      if (!ec) std::make_shared<session>(std::move(socket))->start();',
        '      do_accept();',
        '    });',
        '  }',
        '  tcp::acceptor acceptor_;',
        '};',
        'int main(int argc, char* argv[]) {',
        '  asio::io_context io;',
        '  server s(io, std::atoi(argv[1]));',
        '  io.run();',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: ['server tcp *:argv[1] unknown'],
      wires: [
        '*:argv[1] → server::do_accept (async_accept)',
        '*:argv[1] → server::server (acceptor_(…))',
        '*:argv[1] → session::do_read (async_read_some)',
        'session::do_write → *:argv[1] (async_write)',
      ],
    });
  });

  it('a blocking server hands each accepted connection to a thread; a client gets its endpoints from its caller', async () => {
    const g = await analyze({
      'blocking.cpp': [
        '#include <asio.hpp>',
        '#include <cstdlib>',
        '#include <thread>',
        'using asio::ip::tcp;',
        'void serve_one(tcp::socket sock) {',
        '  char data[512];',
        '  std::size_t n = sock.read_some(asio::buffer(data));',
        '  asio::write(sock, asio::buffer(data, n));',
        '}',
        'void serve(asio::io_context& io, unsigned short port) {',
        '  tcp::acceptor a(io, tcp::endpoint(tcp::v4(), port));',
        '  for (;;) std::thread(serve_one, a.accept()).detach();',
        '}',
        'class peer {',
        ' public:',
        '  peer(asio::io_context& io, const tcp::resolver::results_type& endpoints) : socket_(io) { start(endpoints); }',
        '  void send(const std::string& m) { asio::async_write(socket_, asio::buffer(m), [](std::error_code, std::size_t) {}); }',
        ' private:',
        '  void start(const tcp::resolver::results_type& endpoints) { asio::async_connect(socket_, endpoints, [](std::error_code, tcp::endpoint) {}); }',
        '  tcp::socket socket_;',
        '};',
        'int main(int argc, char* argv[]) {',
        '  asio::io_context io;',
        '  tcp::resolver resolver(io);',
        '  auto endpoints = resolver.resolve(argv[2], "7000");',
        '  peer p(io, endpoints);',
        '  p.send("hello");',
        '  serve(io, std::atoi(argv[1]));',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: ['client tcp argv[2]:7000 unknown', 'server tcp *:argv[1] unknown'],
      wires: [
        '*:argv[1] → serve (tcp::acceptor)',
        '*:argv[1] → serve_one (read_some)',
        'peer::send → argv[2]:7000 (async_write)',
        'peer::start → argv[2]:7000 (async_connect)',
        'serve_one → *:argv[1] (write)',
      ],
    });
  });

  it('UDP: a socket bound to a port serves there, one bound to port 0 does not; an endpoint made from an address', async () => {
    const g = await analyze({
      'udp.cpp': [
        '#include <asio.hpp>',
        'using asio::ip::udp;',
        'constexpr unsigned short kPort = 9500;',
        'void serve(asio::io_context& io) {',
        '  udp::socket socket(io, udp::endpoint(udp::v4(), kPort));',
        '  char data[512];',
        '  udp::endpoint from;',
        '  std::size_t n = socket.receive_from(asio::buffer(data), from);',
        '  socket.send_to(asio::buffer(data, n), from);',
        '}',
        'void ping(asio::io_context& io) {',
        '  udp::socket s(io, udp::endpoint(udp::v4(), 0));',
        '  udp::endpoint to(asio::ip::make_address("10.1.2.3"), 9600);',
        '  s.send_to(asio::buffer("p", 1), to);',
        '}',
        'void daytime(asio::io_context& io) {',
        '  asio::ip::tcp::endpoint ep(asio::ip::tcp::v4(), 13);',
        '  asio::ip::tcp::acceptor acceptor(io, ep);',
        '  asio::ip::tcp::socket socket(io);',
        '  acceptor.accept(socket);',
        '  asio::write(socket, asio::buffer("now"));',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: ['client udp 10.1.2.3:9600 known', 'server tcp *:13 known', 'server udp *:9500 known'],
      wires: ['*:13 → daytime (asio::ip::tcp::acceptor)', '*:9500 → serve (udp::socket)', 'daytime → *:13 (write)', 'ping → 10.1.2.3:9600 (send_to)', 'serve → *:9500 (send_to)'],
    });
  });

  it('`std::bind(f, this, _1)` binds a function, not a socket', async () => {
    const g = await analyze({
      'timer.cpp': [
        '#include <functional>',
        'struct Timer {',
        '  void tick(int n) {}',
        '  void arm() { auto f = std::bind(&Timer::tick, this, std::placeholders::_1); f(1); }',
        '};',
      ].join('\n'),
    });
    assert.equal(g.outside, undefined);
  });
});

describe('outside: files (every language)', () => {
  it('C: fopen and open, the path from a literal, a #define, the environment or a caller; a FILE * passed on; the standard streams left out', async () => {
    const g = await analyze({
      'store.c': [
        '#include <fcntl.h>',
        '#include <stdio.h>',
        '#include <stdlib.h>',
        '#include <unistd.h>',
        '#define LOG_PATH "/var/log/app.log"',
        'static void save(FILE *out, int v) { fprintf(out, "%d\\n", v); }',
        'int load(const char *path) {',
        '  FILE *f = fopen(path, "r");',
        '  int v = 0;',
        '  fscanf(f, "%d", &v);',
        '  fclose(f);',
        '  return v;',
        '}',
        'void note(const char *msg) {',
        '  FILE *log = fopen(LOG_PATH, "a");',
        '  fputs(msg, log);',
        '  fprintf(stderr, "%s\\n", msg);',
        '}',
        'void store(int v) {',
        '  FILE *o = fopen(getenv("STATE_FILE"), "w");',
        '  save(o, v);',
        '}',
        'void raw(void) {',
        '  int fd = open("data.bin", O_RDONLY);',
        '  char buf[16];',
        '  read(fd, buf, sizeof buf);',
        '}',
        'int main(void) { note("start"); store(load("config.txt")); raw(); return 0; }',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: ['file r config.txt known', 'file r data.bin known', 'file w $STATE_FILE unknown', 'file w /var/log/app.log known'],
      wires: ['config.txt → load (fopen)', 'data.bin → raw (open)', 'note → /var/log/app.log (fopen)', 'save → $STATE_FILE (fprintf)', 'store → $STATE_FILE (fopen)'],
    });
  });

  it('C++: file streams opened by their constructor or open(), written with <<, read with getline; string streams and std::cout left out', async () => {
    const g = await analyze({
      'files.cpp': [
        '#include <fstream>',
        '#include <iostream>',
        '#include <sstream>',
        '#include <string>',
        'class Logger {',
        ' public:',
        '  explicit Logger(const std::string& path) : out_(path, std::ios::app) {}',
        '  void write(const std::string& msg) { out_ << msg << "\\n"; }',
        ' private:',
        '  std::ofstream out_;',
        '};',
        'class Store {',
        ' public:',
        '  void open(const std::string& path) { db_.open(path, std::ios::in | std::ios::out); }',
        '  void put(const std::string& v) { db_ << v; }',
        ' private:',
        '  std::fstream db_;',
        '};',
        'static void parse(std::istream& in) { std::string line; std::getline(in, line); }',
        'std::string readConfig(const std::string& path) {',
        '  std::ifstream in(path);',
        '  std::string s;',
        '  in >> s;',
        '  std::ostringstream oss;',
        '  oss << s;',
        '  std::cout << s;',
        '  return oss.str();',
        '}',
        'void readItems() { std::ifstream f("items.txt"); parse(f); }',
        'int main() {',
        '  Logger log("app.log");',
        '  log.write(readConfig("settings.ini"));',
        '  Store st;',
        '  st.open("store.db");',
        '  st.put("x");',
        '  readItems();',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: ['file r items.txt known', 'file r settings.ini known', 'file rw store.db known', 'file w app.log known'],
      wires: [
        'Logger::Logger → app.log (out_(path))',
        'Logger::write → app.log (operator<<)',
        'Store::open → store.db (open)',
        'Store::put → store.db (operator<<)',
        'items.txt → parse (getline)',
        'items.txt → readItems (std::ifstream)',
        'settings.ini → readConfig (std::ifstream)',
        'store.db → Store::open (open)',
      ],
    });
  });

  it('Python: open with and without a mode, a file in a member, json and print(file=…), pathlib; sys.stderr left out', async () => {
    const g = await analyze({
      'files.py': [
        'import json',
        'import os',
        'import sys',
        'from pathlib import Path',
        '',
        'CONFIG = os.environ.get("APP_CONFIG", "config.json")',
        '',
        'class Journal:',
        '    def __init__(self, path):',
        '        self.f = open(path, "a")',
        '',
        '    def add(self, entry):',
        '        self.f.write(entry + "\\n")',
        '',
        'def load():',
        '    with open(CONFIG) as f:',
        '        return json.load(f)',
        '',
        'def save(data, path):',
        '    with open(path, mode="w") as out:',
        '        json.dump(data, out)',
        '',
        'def lines(f, items):',
        '    for x in items:',
        '        print(x, file=f)',
        '',
        'def report():',
        '    with open("report.txt", "w") as r:',
        '        lines(r, ["a"])',
        '    print("done", file=sys.stderr)',
        '',
        'def notes():',
        '    return Path("notes.md").read_text()',
        '',
        'def main():',
        '    j = Journal("journal.log")',
        '    j.add("start")',
        '    save(load(), "out.json")',
        '    report()',
        '    notes()',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: ['file r config.json likely', 'file r notes.md known', 'file w journal.log known', 'file w out.json known', 'file w report.txt known'],
      wires: [
        'config.json → files.load (open)',
        'files.Journal.__init__ → journal.log (open)',
        'files.Journal.add → journal.log (write)',
        'files.lines → report.txt (print)',
        'files.report → report.txt (open)',
        'files.save → out.json (open)',
        'notes.md → files.notes (Path.read_text)',
      ],
    });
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

describe('outside: names that are also built-in object properties', () => {
  // the library tables are looked up by the names the code writes: a function called `constructor` or `toString`
  // must not be read as one of their rows
  it('C: functions named constructor, toString, valueOf are parsed and linked like any other', async () => {
    const g = await analyze({
      'names.c': [
        'static int constructor(int n) { return n + 1; }',
        'static int toString(int n) { return n * 2; }',
        'static int valueOf(int n) { return n - 1; }',
        'int main(void) { return constructor(1) + toString(2) + valueOf(3); }',
        '',
      ].join('\n'),
    });
    assert.deepEqual(g.warnings ?? [], []);
    const names = new Set(g.entities.map((e) => e.name));
    for (const n of ['constructor', 'toString', 'valueOf', 'main']) assert.ok(names.has(n), n);
  });

  it('Python: functions and methods named constructor, toString, valueOf are parsed and linked like any other', async () => {
    const g = await analyze({
      'names.py': [
        'def constructor(n):',
        '    return n + 1',
        '',
        'class Box:',
        '    def toString(self):',
        '        return "box"',
        '    def valueOf(self):',
        '        return 1',
        '',
        'def main():',
        '    b = Box()',
        '    return constructor(1), b.toString(), b.valueOf()',
        '',
      ].join('\n'),
    });
    assert.deepEqual(g.warnings ?? [], []);
    const names = new Set(g.entities.map((e) => e.name));
    for (const n of ['constructor', 'toString', 'valueOf', 'main']) assert.ok(names.has(n), n);
  });
});
