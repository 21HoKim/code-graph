/**
 * Outside: what a program talks to beyond itself, from its code (core/analysis/outside/ and the scanners in
 * core/analysis/extract/net-*.ts). The feature examples are checked in examples.test.ts; these are the other APIs and cases.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { parseYaml, serviceEnv } from '../src/core/docker/composeenv';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { ALL_LANGS, LANGS } from '../src/shared/langs';
import { runLayout } from '../src/webview/layout/layout';
import { ALL_KINDS, project } from '../src/webview/projection';
import { buildTree, OUTSIDE } from '../src/webview/tree';
import { routesOf } from './made-up';
import { programIn } from './programs';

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

describe('outside: libraries (every language)', () => {
  it('RPC, message queues, databases and other protocols in C, by the same categories as C++ and Python', async () => {
    const g = await analyze({
      'clients.c': [
        '#include <stdlib.h>',
        '#include <zmq.h>',
        '#include <mysql/mysql.h>',
        '#include <libpq-fe.h>',
        '#include <hiredis/hiredis.h>',
        '#include <sqlite3.h>',
        '#include <mosquitto.h>',
        '#include <libssh/libssh.h>',
        '#define DB_HOST "db.internal"',
        'void request(void) { void *ctx = zmq_ctx_new(); void *s = zmq_socket(ctx, ZMQ_REQ); zmq_connect(s, "tcp://queue.internal:5555"); zmq_send(s, "x", 1, 0); }',
        'void reply(void) { void *ctx = zmq_ctx_new(); void *s = zmq_socket(ctx, ZMQ_REP); zmq_bind(s, "tcp://*:5556"); char b[4]; zmq_recv(s, b, 4, 0); }',
        'void orders(void) { MYSQL *m = mysql_init(0); mysql_real_connect(m, DB_HOST, "u", "p", "db", 3306, 0, 0); }',
        'void accounts(void) { PQconnectdb("host=pg.internal port=5433 dbname=app"); }',
        'void cache(void) { redisConnect("cache.internal", 6379); }',
        'void local(void) { sqlite3 *db; sqlite3_open("state.db", &db); }',
        'void telemetry(void) { struct mosquitto *m = mosquitto_new(0, 1, 0); mosquitto_connect(m, "broker.internal", 1883, 60); }',
        'void shell(void) { ssh_session s = ssh_new(); ssh_options_set(s, SSH_OPTIONS_HOST, "bastion.internal"); int port = 2222; ssh_options_set(s, SSH_OPTIONS_PORT, &port); ssh_connect(s); }',
      ].join('\n'),
    });
    assert.deepEqual(summary(g), {
      ends: [
        'client mqtt broker.internal:1883 known',
        'client mysql db.internal:3306 known',
        'client postgres pg.internal:5433 known',
        'client redis cache.internal:6379 known',
        'client ssh bastion.internal:2222 known',
        'client zmq queue.internal:5555 known',
        'file rw state.db known',
        'server zmq *:5556 known',
      ],
      wires: [
        '*:5556 → reply (zmq_bind)',
        'accounts → pg.internal:5433 (PQconnectdb)',
        'cache → cache.internal:6379 (redisConnect)',
        'local → state.db (sqlite3_open)',
        'orders → db.internal:3306 (mysql_real_connect)',
        'request → queue.internal:5555 (zmq_connect)',
        'shell → bastion.internal:2222 (ssh_connect)',
        'state.db → local (sqlite3_open)',
        'telemetry → broker.internal:1883 (mosquitto_connect)',
      ],
    });
  });

  it('C++ library classes: what making one does and what its methods do, by type or by a name only it uses', async () => {
    const g = await analyze({
      'net.cpp': [
        '#include <cstdlib>',
        '#include <filesystem>',
        '#include <grpcpp/grpcpp.h>',
        '#include <httplib.h>',
        '#include <zmq.hpp>',
        '#include <QTcpServer>',
        '#include <QTcpSocket>',
        '#include <QNetworkAccessManager>',
        '#include <Poco/Net/HTTPClientSession.h>',
        'namespace fs = std::filesystem;',
        'class Peer { public: void start(); private: QTcpSocket *sock_; };',
        'void Peer::start() { sock_->connectToHost("peer.internal", 4100); }',
        'void rpc() { auto ch = grpc::CreateChannel("rpc.internal:50051", grpc::InsecureChannelCredentials()); }',
        'void serve() { grpc::ServerBuilder b; b.AddListeningPort("0.0.0.0:50051", grpc::InsecureServerCredentials()); }',
        'void web() { httplib::Client cli("http://api.internal:8080"); cli.Get("/x"); }',
        'void site() { httplib::Server svr; svr.listen("0.0.0.0", 8000); }',
        'void sub() { zmq::context_t c; zmq::socket_t s(c, zmq::socket_type::sub); const char *e = std::getenv("BROKER"); s.connect(e ? e : "tcp://queue.internal:6000"); }',
        'void admin() { QTcpServer srv; srv.listen(QHostAddress::Any, 9000); }',
        'void feed() { QNetworkAccessManager nam; nam.get(QNetworkRequest(QUrl("https://feed.internal/v1"))); }',
        'void legacy() { Poco::Net::HTTPClientSession s("legacy.internal", 8081); }',
        'void rotate() { fs::rename("out.part", "out.bin"); }',
      ].join('\n'),
    });
    assert.deepEqual(summary(g).ends, [
      'client grpc rpc.internal:50051 known',
      'client http api.internal:8080 known',
      'client http legacy.internal:8081 known',
      'client https feed.internal:443 known',
      'client tcp peer.internal:4100 known',
      'client zmq queue.internal:6000 likely',
      'file r out.part known',
      'file w out.bin known',
      'server grpc *:50051 known',
      'server http *:8000 known',
      'server tcp *:9000 known',
    ]);
  });

  it('Python: the same categories, asyncio event loops, objects from a library function, file copies', async () => {
    const g = await analyze({
      'clients.py': [
        'import asyncio, os, shutil, sqlite3, smtplib',
        'import grpc, redis, psycopg2, pymongo, paramiko, zmq',
        'import paho.mqtt.client as mqtt',
        '',
        'def rpc(): grpc.insecure_channel("rpc.internal:50051")',
        'def serve():',
        '    server = grpc.server(None)',
        '    server.add_insecure_port("[::]:50051")',
        'def sub():',
        '    ctx = zmq.Context()',
        '    s = ctx.socket(zmq.SUB)',
        '    s.connect(os.environ.get("BROKER") or "tcp://queue.internal:6000")',
        'def cache(): redis.Redis(host="cache.internal")',
        'def accounts(): psycopg2.connect("postgresql://app@pg.internal/app")',
        'def docs(): pymongo.MongoClient("mongodb://docs.internal")',
        'def local(): sqlite3.connect("state.db")',
        'def mail(): smtplib.SMTP("mail.internal")',
        'def shell():',
        '    c = paramiko.SSHClient()',
        '    c.connect("bastion.internal", port=2222)',
        'def telemetry():',
        '    c = mqtt.Client()',
        '    c.connect("broker.internal", 1883)',
        'async def stream():',
        '    loop = asyncio.get_running_loop()',
        '    await loop.create_connection(lambda: None, "stream.internal", 7000)',
        'def rotate(): shutil.move("out.part", "out.bin")',
        'def dial():',
        '    h = os.environ.get("PEER")',
        '    asyncio.open_connection(h if h else "10.0.0.9", 9)',
      ].join('\n'),
    });
    assert.deepEqual(summary(g).ends, [
      'client grpc rpc.internal:50051 known',
      'client mongodb docs.internal:27017 known',
      'client mqtt broker.internal:1883 known',
      'client postgres pg.internal:5432 known',
      'client redis cache.internal:6379 known',
      'client smtp mail.internal:25 known',
      'client ssh bastion.internal:2222 known',
      'client tcp 10.0.0.9:9 likely',
      'client tcp stream.internal:7000 known',
      'client zmq queue.internal:6000 likely',
      'file r out.part known',
      'file rw state.db known',
      'file w out.bin known',
      'server grpc *:50051 known',
    ]);
  });

  it('C++ database libraries: the database named by a backend or by the URL, a file database as a file', async () => {
    const g = await analyze({
      'db.cpp': [
        '#include <soci/soci.h>',
        '#include <Poco/Data/Session.h>',
        '#include <pqxx/pqxx>',
        '#include <sw/redis++/redis++.h>',
        '#include <mysqlx/xdevapi.h>',
        '#include <QSqlDatabase>',
        '#include <cstdlib>',
        'using namespace soci;',
        'const char *ORDERS = "host=orders.internal port=3307 dbname=orders";',
        'void orders() { session sql(mysql, ORDERS); }',
        'void accounts() { soci::session sql("postgresql://dbname=app host=pg.internal port=5433"); }',
        'void local() { soci::session sql(soci::sqlite3, "db=state.db timeout=2"); }',
        'void later() { soci::session sql; const char *h = std::getenv("AUDIT_DB"); sql.open(soci::postgresql, h ? h : "host=audit.internal"); }',
        'void reports() { Poco::Data::Session s("MySQL", "host=reports.internal;port=3308;db=r"); }',
        'void ledger() { pqxx::connection c{"postgresql://app@ledger.internal/ledger"}; }',
        'void cache() { sw::redis::Redis r("tcp://cache.internal:6380"); }',
        'void docs() { mysqlx::Session s("mysqlx://app@docs.internal:33060/docs"); }',
        'void qt() { QSqlDatabase db = QSqlDatabase::addDatabase("QPSQL"); db.setHostName("qt.internal"); db.setPort(5434); db.open(); }',
        'void qtlocal() { QSqlDatabase db = QSqlDatabase::addDatabase("QSQLITE"); db.setDatabaseName("cache.sqlite"); db.open(); }',
      ].join('\n'),
    });
    assert.deepEqual(summary(g).wires, [
      'accounts → pg.internal:5433 (soci::session)',
      'cache → cache.internal:6380 (sw::redis::Redis)',
      'cache.sqlite → qtlocal (open)',
      'docs → docs.internal:33060 (mysqlx::Session)',
      'later → audit.internal:5432 (open)',
      'ledger → ledger.internal:5432 (pqxx::connection)',
      'local → state.db (soci::session)',
      'orders → orders.internal:3307 (session)',
      'qt → qt.internal:5434 (open)',
      'qtlocal → cache.sqlite (open)',
      'reports → reports.internal:3308 (Poco::Data::Session)',
      'state.db → local (soci::session)',
    ]);
    assert.deepEqual(summary(g).ends, [
      'client mysql docs.internal:33060 known',
      'client mysql orders.internal:3307 known',
      'client mysql reports.internal:3308 known',
      'client postgres audit.internal:5432 likely',
      'client postgres ledger.internal:5432 known',
      'client postgres pg.internal:5433 known',
      'client postgres qt.internal:5434 known',
      'client redis cache.internal:6380 known',
      'file rw cache.sqlite known',
      'file rw state.db known',
    ]);
  });

  it('Python database libraries: the same, by URL (SQLAlchemy and the others taking one)', async () => {
    const g = await analyze({
      'db.py': [
        'import os, sqlalchemy, databases, dataset, peewee',
        'from sqlalchemy import create_engine',
        'from sqlalchemy.ext.asyncio import create_async_engine',
        'ORDERS = "mysql+pymysql://app@orders.internal:3307/orders"',
        'def orders(): create_engine(ORDERS)',
        'def accounts(): create_async_engine("postgresql+asyncpg://app@pg.internal:5433/app")',
        'def local(): sqlalchemy.create_engine("sqlite:///state.db")',
        'def audit(): databases.Database(os.environ.get("AUDIT_DB", "postgresql://audit.internal/audit"))',
        'def reports(): dataset.connect("mysql://reports.internal:3308/r")',
        'def ledger(): peewee.PostgresqlDatabase("ledger", host="ledger.internal")',
        'def qtlocal(): peewee.SqliteDatabase("cache.sqlite")',
      ].join('\n'),
    });
    assert.deepEqual(summary(g).wires, [
      'cache.sqlite → db.qtlocal (peewee.SqliteDatabase)',
      'db.accounts → pg.internal:5433 (sqlalchemy.ext.asyncio.create_async_engine)',
      'db.audit → audit.internal:5432 (databases.Database)',
      'db.ledger → ledger.internal:5432 (peewee.PostgresqlDatabase)',
      'db.local → state.db (sqlalchemy.create_engine)',
      'db.orders → orders.internal:3307 (sqlalchemy.create_engine)',
      'db.qtlocal → cache.sqlite (peewee.SqliteDatabase)',
      'db.reports → reports.internal:3308 (dataset.connect)',
      'state.db → db.local (sqlalchemy.create_engine)',
    ]);
    assert.deepEqual(summary(g).ends, [
      'client mysql orders.internal:3307 known',
      'client mysql reports.internal:3308 known',
      'client postgres audit.internal:5432 likely',
      'client postgres ledger.internal:5432 known',
      'client postgres pg.internal:5433 known',
      'file rw cache.sqlite known',
      'file rw state.db known',
    ]);
  });

  it('a default behind a variable read from the environment (C: `h ? h : "…"`) and a Unix socket’s path', async () => {
    const g = await analyze({
      'dial.c': [
        '#include <arpa/inet.h>',
        '#include <stdlib.h>',
        '#include <string.h>',
        '#include <sys/socket.h>',
        '#include <sys/un.h>',
        'void dial(void) {',
        '  const char *h = getenv("PEER_HOST");',
        '  int fd = socket(AF_INET, SOCK_STREAM, 0);',
        '  struct sockaddr_in a = {0};',
        '  a.sin_port = htons(7000);',
        '  inet_pton(AF_INET, h ? h : "10.0.0.7", &a.sin_addr);',
        '  connect(fd, (struct sockaddr *)&a, sizeof a);',
        '}',
        'void control(void) {',
        '  int fd = socket(AF_UNIX, SOCK_STREAM, 0);',
        '  struct sockaddr_un a = {0};',
        '  strncpy(a.sun_path, "/run/app.sock", sizeof a.sun_path - 1);',
        '  connect(fd, (struct sockaddr *)&a, sizeof a);',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(summary(g).ends, ['client tcp 10.0.0.7:7000 likely', 'client unix /run/app.sock known']);
  });
});

describe('outside: under Docker Compose (every language)', () => {
  it('an address read from the environment: the value the compose services give it, the code’s default otherwise', async () => {
    const g = await analyze({
      'compose.yaml': [
        'x-node: &node',
        '  image: example/node:local',
        '  environment:',
        '    PEER_PORT: "9200"',
        'services:',
        '  server:',
        '    <<: *node',
        '    env_file: [server.env]',
        '  client:',
        '    <<: *node',
        '    environment:',
        '      - PEER_HOST=${PEER_HOST:-10.0.0.30}',
        '      - PEER_PORT=9200',
        '      - TRACE',
      ].join('\n'),
      'server.env': ['# where the server writes', 'LOG_PATH=/var/log/app.log'].join('\n'),
      'client.c': [
        '#include <arpa/inet.h>',
        '#include <stdlib.h>',
        '#include <sys/socket.h>',
        'void dial(void) {',
        '  const char *h = getenv("PEER_HOST");',
        '  int fd = socket(AF_INET, SOCK_STREAM, 0);',
        '  struct sockaddr_in a = {0};',
        '  a.sin_port = htons(atoi(getenv("PEER_PORT")));',
        '  inet_pton(AF_INET, h ? h : "127.0.0.1", &a.sin_addr);',
        '  connect(fd, (struct sockaddr *)&a, sizeof a);',
        '}',
      ].join('\n'),
      'server.py': [
        'import os, socket',
        'LOG = os.environ.get("LOG_PATH", "app.log")',
        'def serve():',
        '    s = socket.create_server(("0.0.0.0", int(os.environ.get("PEER_PORT", "7000"))))',
        '    with open(LOG, "a") as f: f.write("up")',
        '    print(os.environ.get("TRACE", "off"))',
      ].join('\n'),
    });
    assert.deepEqual(summary(g).ends, ['client tcp 10.0.0.30:9200 likely', 'file w /var/log/app.log likely', 'server tcp *:9200 likely']);
    const host = g.outside!.find((e) => e.role === 'client')!.host!;
    assert.deepEqual(
      host.steps.filter((x) => x.file === 'compose.yaml').map((x) => `${x.text} @${x.line}`),
      ['$PEER_HOST = 10.0.0.30 (client) @12'],
      'where Compose sets it',
    );
  });
});

describe('compose files read without Docker', () => {
  it('the YAML compose files use: flow collections, comments, block scalars, lists of mappings, anchors', () => {
    const { value } = parseYaml(
      [
        '# a project',
        'x-base: &base { image: "app:1", environment: { A: "1" } }',
        'services:',
        '  web:',
        '    <<: *base',
        '    command: ["sh", "-c", "echo # not a comment"]',
        '    healthcheck:',
        '      test: |',
        '        curl -f http://localhost/',
        '    ports:',
        '      - target: 80',
        '        published: 8080 # the host side',
        "    labels: { note: 'it''s' }",
      ].join('\n'),
    );
    // maps hold only their own keys (no built-in properties): compared as plain data
    assert.deepEqual(JSON.parse(JSON.stringify(value)), {
      'x-base': { image: 'app:1', environment: { A: '1' } },
      services: {
        web: {
          image: 'app:1',
          environment: { A: '1' },
          command: ['sh', '-c', 'echo # not a comment'],
          healthcheck: { test: null },
          ports: [{ target: '80', published: '8080' }],
          labels: { note: "it's" },
        },
      },
    });
  });

  it('keys named like built-in object properties are keys like any other: services, variables, __proto__', () => {
    const { value } = parseYaml(
      ['services:', '  constructor:', '    environment:', '      toString: "1"', '      __proto__: "2"', '      hasOwnProperty: "3"'].join('\n'),
    );
    type Map = { [k: string]: Map | string };
    const env = (((value as Map).services as Map)['constructor'] as Map)['environment'] as Map;
    assert.deepEqual(Object.keys(env), ['toString', '__proto__', 'hasOwnProperty']);
    assert.equal(env.__proto__, '2');
    const vars = serviceEnv(['services:', '  constructor:', '    environment:', '      toString: "1"', '      __proto__: "2"'].join('\n'), 'compose.yaml', '/w', '/w', new Map());
    assert.deepEqual(
      vars.map((v) => `${v.service} ${v.key}=${v.value}`),
      ['constructor toString=1', 'constructor __proto__=2'],
    );
  });

  it('an env file line with a long run of spaces and a carriage return in its value: read at once, its variable kept', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-envfile-'));
    try {
      fs.writeFileSync(path.join(dir, 'app.env'), `NAME=${' '.repeat(3000)}first\rsecond\nPORT=7000 # the default\n`);
      const started = performance.now();
      const vars = serviceEnv(['services:', '  app:', '    env_file: app.env'].join('\n'), 'compose.yaml', dir, dir, new Map());
      // the time grew with the cube of the line's length: about 4 s for this line, minutes for a longer one
      assert.ok(performance.now() - started < 1000, `read in ${Math.round(performance.now() - started)} ms`);
      assert.deepEqual(
        vars.map((v) => `${v.key}=${JSON.stringify(v.value)} @${v.line}`),
        ['NAME="first\\rsecond" @1', 'PORT="7000" @2'],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('outside: on the circuit', () => {
  it('stands at the far edge, its wires straight across and drawn in their own direction', async () => {
    const dir = path.join(ROOT, 'examples', 'python', 'features', 'outside');
    const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
    const p = project(buildTree(g, 'files'), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
    const l = runLayout(p, { style: 'circuit', dir: 'RIGHT', measure: (s) => s.length * 7, counts: () => '' });
    const routes = routesOf(l);
    const out = l.boxes.get(OUTSIDE)!;
    for (const [id, b] of l.boxes) if (!p.nodes.get(id)?.t.outside) assert.ok(b.x + b.w <= out.x, `${id} left of the Outside`);
    const net = p.edges.filter((e) => e.kind === 'net');
    assert.ok(net.some((e) => p.nodes.get(e.src)?.t.endpoint), 'some wires come in from an endpoint');
    for (const e of net) {
      const pts = routes.get(e.id)!;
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

describe('outside: addresses and paths built or handed over (every language)', () => {
  it('C/C++: a path built from parts (a `*` width taking an argument), an endpoint passed as a value, a temporary object’s constructor arguments', async () => {
    const g = await analyze({
      'paths.cpp': [
        '#include <boost/asio.hpp>',
        '#include <cstdio>',
        '#include <cstdlib>',
        '#include <cstring>',
        '#include <filesystem>',
        '#include <fstream>',
        '#include <string>',
        'using boost::asio::ip::tcp;',
        'namespace fs = std::filesystem;',
        'const std::string ROOT = "/srv/www";',
        'const char *LOGS = "/var/log/app";',
        'const std::string INI = ROOT + "/app.ini";',
        'void ini() { std::ifstream in(INI); }',
        'void page() { std::ifstream in(ROOT + "/index.html"); }',
        'void conf() { fs::path p = fs::path(ROOT) / "conf" / "app.toml"; std::ifstream in(p); }',
        'void cache() { const char *h = std::getenv("CACHE_DIR"); std::string p = h ? h : "/tmp/cache"; p += "/blob.bin"; std::ofstream out(p); }',
        'void log(int day) { char p[256]; snprintf(p, sizeof p, "%s/day-%d.log", LOGS, day); FILE *f = fopen(p, "a"); }',
        'void part(int n) { char p[256]; snprintf(p, sizeof p, "%s/part-%0*d.dat", LOGS, 4, n); FILE *f = fopen(p, "w"); }',
        'void spool() { char p[256]; strcpy(p, LOGS); strcat(p, "/spool"); FILE *f = fopen(p, "w"); }',
        'void user(const std::string &name) { std::ofstream out(std::string("/home/") + name + "/.cfg"); }',
        'void users() { user("ada"); }',
        'tcp::endpoint peer() { return tcp::endpoint(boost::asio::ip::make_address("10.0.0.5"), 7000); }',
        'void dial(tcp::socket &s, const tcp::endpoint &ep) { s.connect(ep); }',
        'void start(boost::asio::io_context &io) { tcp::socket s(io); dial(s, peer()); }',
        'void direct(boost::asio::io_context &io) { tcp::socket s(io); s.connect(peer()); }',
        'class Server {',
        ' public:',
        '  explicit Server(int port) : port_(port) {}',
        '  void run() { boost::asio::io_context io; tcp::acceptor a(io, tcp::endpoint(tcp::v4(), port_)); }',
        ' private:',
        '  int port_;',
        '};',
        'int main() { Server(8080).run(); }',
      ].join('\n'),
    });
    assert.deepEqual(summary(g).wires, [
      '*:8080 → Server::run (tcp::acceptor)',
      '/srv/www/app.ini → ini (std::ifstream)',
      '/srv/www/conf/app.toml → conf (std::ifstream)',
      '/srv/www/index.html → page (std::ifstream)',
      'cache → /tmp/cache/blob.bin (std::ofstream)',
      'dial → 10.0.0.5:7000 (connect)',
      'direct → 10.0.0.5:7000 (connect)',
      'log → /var/log/app/day-{day}.log (fopen)',
      'part → /var/log/app/part-{n}.dat (fopen)',
      'spool → /var/log/app/spool (fopen)',
      'user → /home/ada/.cfg (std::ofstream)',
    ]);
    assert.deepEqual(summary(g).ends, [
      'client tcp 10.0.0.5:7000 known',
      'file r /srv/www/app.ini known',
      'file r /srv/www/conf/app.toml known',
      'file r /srv/www/index.html known',
      'file w /home/ada/.cfg known',
      'file w /tmp/cache/blob.bin likely',
      'file w /var/log/app/day-{day}.log unknown',
      'file w /var/log/app/part-{n}.dat unknown',
      'file w /var/log/app/spool known',
      'server tcp *:8080 known',
    ]);
  });

  it('Python: the same', async () => {
    const g = await analyze({
      'paths.py': [
        'import os, socket, socketserver',
        'from pathlib import Path',
        'ROOT = "/srv/www"',
        'LOGS = "/var/log/app"',
        'from settings import INI',
        'def ini(): open(INI)',
        'def page(): open(ROOT + "/index.html")',
        'def conf(): open(Path(ROOT) / "conf" / "app.toml")',
        'def cache():',
        '    p = os.environ.get("CACHE_DIR") or "/tmp/cache"',
        '    p += "/blob.bin"',
        '    open(p, "w")',
        'def log(day): open(f"{LOGS}/day-{day}.log", "a")',
        'def part(n): open("%s/part-%0*d.dat" % (LOGS, 4, n), "w")',
        'def spool(): open(os.path.join(LOGS, "spool"), "w")',
        'def user(name): open("/home/" + name + "/.cfg", "w")',
        'def users(): user("ada")',
        'def peer(): return ("10.0.0.5", 7000)',
        'def dial(addr): socket.create_connection(addr)',
        'def start(): dial(peer())',
        'def direct(): socket.create_connection(peer())',
        'class Server:',
        '    def __init__(self, port): self.port = port',
        '    def run(self): socketserver.TCPServer(("0.0.0.0", self.port), None)',
        'if __name__ == "__main__":',
        '    Server(8080).run()',
      ].join('\n'),
      'settings.py': ['import os', 'ROOT = "/srv/www"', 'INI = os.path.join(ROOT, "app.ini")'].join('\n'),
    });
    assert.deepEqual(summary(g).wires, [
      '*:8080 → paths.Server.run (socketserver.TCPServer)',
      '/srv/www/app.ini → paths.ini (open)',
      '/srv/www/conf/app.toml → paths.conf (open)',
      '/srv/www/index.html → paths.page (open)',
      'paths.cache → /tmp/cache/blob.bin (open)',
      'paths.dial → 10.0.0.5:7000 (socket.create_connection)',
      'paths.direct → 10.0.0.5:7000 (socket.create_connection)',
      'paths.log → /var/log/app/day-{day}.log (open)',
      'paths.part → /var/log/app/part-{n}.dat (open)',
      'paths.spool → /var/log/app/spool (open)',
      'paths.user → /home/ada/.cfg (open)',
    ]);
    assert.deepEqual(summary(g).ends, [
      'client tcp 10.0.0.5:7000 known',
      'file r /srv/www/app.ini known',
      'file r /srv/www/conf/app.toml known',
      'file r /srv/www/index.html known',
      'file w /home/ada/.cfg known',
      'file w /tmp/cache/blob.bin likely',
      'file w /var/log/app/day-{day}.log unknown',
      'file w /var/log/app/part-{n}.dat unknown',
      'file w /var/log/app/spool known',
      'server tcp *:8080 known',
    ]);
  });
});

/** The endpoints a function is wired to, by label: what the handle it was given turned out to be. */
const endsOf = (g: CodeGraph, fn: string): string[] => {
  const label = new Map((g.outside ?? []).map((e) => [e.id, `${e.role} ${e.proto ?? '-'} ${e.label}`]));
  const id = g.entities.find((e) => e.qname === fn)?.id;
  assert.ok(id, `${fn} in ${g.entities.map((e) => e.qname).join(', ')}`);
  return [...new Set(g.relations.filter((r) => r.kind === 'net' && (r.from === id || r.to === id)).map((r) => label.get(r.from) ?? label.get(r.to)!))].sort();
};

describe('outside: a handle followed wherever the code hands it', () => {
  it('C++: a TLS stream made over a socket, given to functions of another file, on both sides', async () => {
    const g = await analyze({
      'wire.hpp': ['#pragma once', '#include <boost/asio/ssl.hpp>', 'using boost::asio::ip::tcp;', 'namespace ssl = boost::asio::ssl;', 'using Stream = ssl::stream<tcp::socket>;', 'void put(ssl::stream<tcp::socket>& stream);', 'void take(ssl::stream<tcp::socket>& stream);', 'void answer(ssl::stream<tcp::socket>& stream);'].join('\n'),
      'wire.cpp': [
        '#include "wire.hpp"',
        'void put(ssl::stream<tcp::socket>& stream) { http::write(stream, req); }',
        'void take(ssl::stream<tcp::socket>& stream) { http::read(stream, buf, res); }',
        'void answer(ssl::stream<tcp::socket>& stream) { http::write(stream, res); }',
      ].join('\n'),
      'client.cpp': [
        '#include "wire.hpp"',
        'void ask(boost::asio::io_context& io, ssl::context& ctx) {',
        '  tcp::socket sock(io);',
        '  sock.connect(tcp::endpoint(boost::asio::ip::make_address("192.0.2.7"), 8443));',
        '  ssl::stream<tcp::socket> stream(std::move(sock), ctx);',
        '  put(stream);',
        '  take(stream);',
        '}',
      ].join('\n'),
      'server.cpp': [
        '#include "wire.hpp"',
        'void serve(tcp::socket sock, ssl::context& ctx) {',
        '  std::optional<ssl::stream<tcp::socket>> stream;',
        '  stream.emplace(std::move(sock), ctx);',
        '  answer(*stream);',
        '}',
        'void run(boost::asio::io_context& io, ssl::context& ctx) {',
        '  tcp::acceptor acceptor(io, tcp::endpoint(tcp::v4(), 9443));',
        '  for (;;) {',
        '    tcp::socket s = acceptor.accept();',
        '    serve(std::move(s), ctx);',
        '  }',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(endsOf(g, 'put'), ['client tcp 192.0.2.7:8443']);
    assert.deepEqual(endsOf(g, 'take'), ['client tcp 192.0.2.7:8443']);
    assert.deepEqual(endsOf(g, 'answer'), ['server tcp *:9443']);
    assert.equal(g.outside!.length, 2, summary(g).ends.join('\n'));
  });

  it('C++: a connection a function returns, one given back with its caller’s own, members made over another', async () => {
    const g = await analyze({
      'a.cpp': [
        'using boost::asio::ip::tcp;',
        'tcp::socket dial(boost::asio::io_context& io) {',
        '  tcp::socket s(io);',
        '  s.connect(tcp::endpoint(boost::asio::ip::make_address("192.0.2.1"), 7001));',
        '  return s;',
        '}',
        'ssl::stream<tcp::socket> login(tcp::socket raw, ssl::context& ctx) {',
        '  ssl::stream<tcp::socket> tls(std::move(raw), ctx);',
        '  return tls;',
        '}',
        'void say(tcp::socket& s) { boost::asio::write(s, buf); }',
        'void hear(ssl::stream<tcp::socket>& s) { boost::asio::read(s, buf); }',
        'void reply(ssl::stream<tcp::socket>& s) { boost::asio::write(s, buf); }',
        'void caller(boost::asio::io_context& io, ssl::context& ctx) {',
        '  auto s = dial(io);',
        '  say(s);',
        '  auto tls = login(std::move(s), ctx);',
        '  hear(tls);',
        '}',
        'class Session {',
        ' public:',
        '  Session(tcp::socket s, ssl::context& ctx) : stream_(std::move(s), ctx) {}',
        '  void go() { reply(stream_); }',
        ' private:',
        '  ssl::stream<tcp::socket> stream_;',
        '};',
        'void host(boost::asio::io_context& io, ssl::context& ctx) {',
        '  tcp::acceptor acceptor(io, tcp::endpoint(tcp::v4(), 7002));',
        '  tcp::socket c = acceptor.accept();',
        '  auto t = login(std::move(c), ctx);',
        '  t.write_some(buf);',
        '  tcp::socket d = acceptor.accept();',
        '  Session one(std::move(d), ctx);',
        '  one.go();',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(endsOf(g, 'say'), ['client tcp 192.0.2.1:7001']);
    assert.deepEqual(endsOf(g, 'hear'), ['client tcp 192.0.2.1:7001'], 'login gives back what this caller gave it, not the server’s');
    assert.deepEqual(endsOf(g, 'host'), ['server tcp *:7002']);
    assert.deepEqual(endsOf(g, 'reply'), ['server tcp *:7002']);
    assert.equal(g.outside!.length, 2, summary(g).ends.join('\n'));
  });

  it('C: a descriptor a function of another file returns, through a function returning that', async () => {
    const g = await analyze({
      'dial.h': 'int dial(void);\nint dial_again(void);\n',
      'dial.c': [
        '#include "dial.h"',
        'int dial(void) {',
        '  struct sockaddr_in a = {0};',
        '  a.sin_port = htons(7003);',
        '  inet_pton(AF_INET, "192.0.2.3", &a.sin_addr);',
        '  int fd = socket(AF_INET, SOCK_STREAM, 0);',
        '  connect(fd, (struct sockaddr *)&a, sizeof a);',
        '  return fd;',
        '}',
        'int dial_again(void) { return dial(); }',
      ].join('\n'),
      'main.c': [
        '#include "dial.h"',
        'static int link_fd;',
        'void put(int fd) { send(fd, "x", 1, 0); }',
        'void beat(void) { send(link_fd, "x", 1, 0); }',
        'int main(void) {',
        '  int fd = dial_again();',
        '  recv(fd, buf, sizeof buf, 0);',
        '  put(dial());',
        '  link_fd = dial();',
        '  beat();',
        '  return 0;',
        '}',
      ].join('\n'),
    });
    for (const f of ['put', 'beat', 'main', 'dial']) assert.deepEqual(endsOf(g, f), ['client tcp 192.0.2.3:7003'], f);
    assert.equal(g.outside!.length, 1, summary(g).ends.join('\n'));
  });

  it('Python: a connection wrapped in TLS, returned, kept in a member and read as a file', async () => {
    const g = await analyze({
      'net.py': [
        'import socket',
        'import ssl',
        '',
        'def dial():',
        '    raw = socket.create_connection(("192.0.2.4", 7004))',
        '    tls = ssl.create_default_context().wrap_socket(raw, server_hostname="x")',
        '    return tls',
        '',
        'def secure(ctx, sock):',
        '    return ctx.wrap_socket(sock, server_side=True)',
      ].join('\n'),
      'app.py': [
        'import socket',
        'from net import dial, secure',
        '',
        'def put(conn):',
        '    conn.sendall(b"x")',
        '',
        'class Link:',
        '    def __init__(self):',
        '        self.conn = dial()',
        '    def beat(self):',
        '        self.conn.sendall(b"x")',
        '',
        'def lines(conn):',
        '    f = conn.makefile("rb")',
        '    return f.readline()',
        '',
        'def reply(conn):',
        '    conn.sendall(b"x")',
        '',
        'def serve(ctx):',
        '    srv = socket.socket()',
        '    srv.bind(("0.0.0.0", 7005))',
        '    srv.listen()',
        '    c, _ = srv.accept()',
        '    reply(secure(ctx, c))',
        '',
        'def main():',
        '    c = dial()',
        '    put(c)',
        '    lines(c)',
      ].join('\n'),
    });
    for (const f of ['app.put', 'app.Link.beat', 'app.lines']) assert.deepEqual(endsOf(g, f), ['client tcp 192.0.2.4:7004'], f);
    assert.deepEqual(endsOf(g, 'app.reply'), ['server tcp *:7005']);
    assert.equal(g.outside!.length, 2, summary(g).ends.join('\n'));
  });
});

describe('outside: a handle made in the return statement (every language)', () => {
  it('goes to the caller, and on through a function that returns the call', async () => {
    const g = await analyze({
      'net.py': [
        'import socket',
        'class Client:',
        '    def __init__(self):',
        '        self.sock = again(7003)',
        '    def talk(self):',
        '        self.sock.sendall(b"x")',
        'def dial(p):',
        '    return socket.create_connection(("192.0.2.1", 7001))',
        'def again(p):',
        '    return dial(p)',
        'def ask():',
        '    s = dial(80)',
        '    s.sendall(b"x")',
        'def log_file():',
        '    return open("app.log", "w")',
        'def note():',
        '    f = log_file()',
        '    f.write("x")',
        'def noted():',
        '    with log_file() as f:',
        '        f.write("x")',
        'def plain():',
        '    return (socket.socket())',
        'def by_hand():',
        '    s = plain()',
        '    s.connect(("192.0.2.2", 7002))',
        '    s.sendall(b"x")',
        'def listen_on():',
        '    return socket.create_server(("0.0.0.0", 9002))',
        'def serve():',
        '    srv = listen_on()',
        '    conn, _ = srv.accept()',
        '    conn.sendall(b"x")',
      ].join('\n'),
      'file.c': [
        '#include <stdio.h>',
        'FILE *open_log(const char *name) { return fopen(name, "w"); }',
        'void c_note(void) { FILE *f = open_log("c.log"); fputs("x", f); }',
        'int make(void) { return socket(AF_INET, SOCK_STREAM, 0); }',
        'void c_ask(void) {',
        '  int fd = make();',
        '  struct sockaddr_in a;',
        '  inet_pton(AF_INET, "192.0.2.3", &a.sin_addr);',
        '  a.sin_port = htons(7003);',
        '  connect(fd, (struct sockaddr *)&a, sizeof a);',
        '  send(fd, "x", 1, 0);',
        '}',
      ].join('\n'),
      'file.cpp': [
        '#include <fstream>',
        '#include <memory>',
        'std::ofstream openLog(const std::string &name) { return std::ofstream(name); }',
        'void cppNote() { auto f = openLog("cpp.log"); f << "x"; }',
        'std::unique_ptr<std::ifstream> openIn() { return std::make_unique<std::ifstream>("in.txt"); }',
        'void cppRead() { auto in = openIn(); std::string s; in->read(s.data(), 1); }',
        'tcp::acceptor listenOn(io_context &io) { return tcp::acceptor(io, tcp::endpoint(tcp::v4(), 9001)); }',
        'void cppServe(io_context &io) { auto a = listenOn(io); auto s = a.accept(); s.write_some(buf); }',
      ].join('\n'),
    });
    assert.deepEqual(endsOf(g, 'net.ask'), ['client tcp 192.0.2.1:7001']);
    assert.deepEqual(endsOf(g, 'net.Client.talk'), ['client tcp 192.0.2.1:7001']);
    assert.deepEqual(endsOf(g, 'net.note'), ['file - app.log']);
    assert.deepEqual(endsOf(g, 'net.noted'), ['file - app.log']);
    assert.deepEqual(endsOf(g, 'net.by_hand'), ['client tcp 192.0.2.2:7002']);
    assert.deepEqual(endsOf(g, 'net.serve'), ['server tcp *:9002']);
    assert.deepEqual(endsOf(g, 'c_note'), ['file - c.log']);
    assert.deepEqual(endsOf(g, 'c_ask'), ['client - 192.0.2.3:7003']);
    assert.deepEqual(endsOf(g, 'cppNote'), ['file - cpp.log']);
    assert.deepEqual(endsOf(g, 'cppRead'), ['file - in.txt']);
    assert.deepEqual(endsOf(g, 'cppServe'), ['server tcp *:9001']);
    assert.equal(g.outside!.length, 9, summary(g).ends.join('\n'));
  });
});

describe('outside: a program of many modules that hand their connections and files on', () => {
  const MODULES = 10;
  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: each goes through the functions it is handed to, and through no other`, async () => {
      const g = await analyze(Object.fromEntries(programIn(lang, MODULES, 1).map((f) => [f.rel, f.text])));
      const names = new Map(g.entities.map((e) => [e.id, e.def?.file ?? '']));
      /** The modules whose functions are wired to an endpoint, or from it. */
      const wired = (end: string, side: 'from' | 'to') =>
        g.relations
          .filter((r) => r.kind === 'net' && r[side] === end)
          .map((r) => Number(/link(\d+)\./.exec(names.get(side === 'from' ? r.to : r.from)!)![1]))
          .sort((a, b) => a - b);
      const near = (...modules: number[]) => modules.map((m) => m % MODULES).sort((a, b) => a - b);
      const ends = new Map(g.outside!.map((e) => [e.label, e]));
      assert.equal(ends.size, 2 * MODULES);
      for (let m = 0; m < MODULES; m++) {
        // `open` of module m names the port, `dial` of the one after connects, whoever called `open` hands it on from there
        const connection = ends.get(`10.0.0.3:${7000 + m}`)!;
        assert.deepEqual([connection.role, connection.conf], ['client', 'known']);
        assert.deepEqual([wired(connection.id, 'to'), wired(connection.id, 'from')], [near(m + 1, m + 1), near(m + 3)]);
        const log = ends.get(`/var/log/link${m}.log`)!;
        assert.deepEqual([log.role, log.access, log.conf], ['file', 'w', 'known']);
        assert.deepEqual([wired(log.id, 'to'), wired(log.id, 'from')], [near(m, m, m + 6), []]);
      }
    });
});

describe('outside: library objects declared elsewhere', () => {
  it('C++: a class member, a parameter, a variable of the file, made in the constructor, set part by part', async () => {
    const g = await analyze({
      'store.hpp': [
        '#pragma once',
        '#include <soci/soci.h>',
        'class Store {',
        ' public:',
        '  Store();',
        '  void open(const std::string& dsn);',
        '  void report();',
        ' private:',
        '  soci::session db_;',
        '  httplib::Client cli_;',
        '  std::unique_ptr<soci::session> spare_;',
        '  QSqlDatabase qt_;',
        '};',
      ].join('\n'),
      'store.cpp': [
        '#include "store.hpp"',
        'static soci::session shared;',
        'Store::Store() : cli_("http://192.0.2.9:8080") {}',
        'void Store::open(const std::string& dsn) { db_.open(soci::mysql, dsn); }',
        'void Store::report() {',
        '  spare_ = std::make_unique<soci::session>(soci::postgresql, "host=192.0.2.10 port=5433");',
        '  shared.open(soci::mysql, "host=192.0.2.11 port=3307");',
        '}',
        'void attach(soci::session& s) { s.open(soci::postgresql, "host=192.0.2.12 port=5434"); }',
        'void other(std::map<int, int>& m) { m.get(1); }',
      ].join('\n'),
    });
    assert.deepEqual(endsOf(g, 'Store::Store'), ['client http 192.0.2.9:8080']);
    assert.deepEqual(endsOf(g, 'Store::open'), ['client mysql ?']);
    assert.deepEqual(endsOf(g, 'Store::report'), ['client mysql 192.0.2.11:3307', 'client postgres 192.0.2.10:5433']);
    assert.deepEqual(endsOf(g, 'attach'), ['client postgres 192.0.2.12:5434']);
    assert.deepEqual(endsOf(g, 'other'), []);
  });

  it('Python: what a member made by a library makes', async () => {
    const g = await analyze({
      'q.py': [
        'import zmq',
        '',
        'class Queue:',
        '    def __init__(self):',
        '        self.ctx = zmq.Context()',
        '    def start(self):',
        '        self.out = self.ctx.socket(zmq.PUSH)',
        '        self.out.connect("tcp://192.0.2.13:5555")',
        '    def put(self, x):',
        '        self.out.send(x)',
      ].join('\n'),
    });
    assert.deepEqual(endsOf(g, 'q.Queue.put'), ['client zmq 192.0.2.13:5555']);
  });
});

describe('outside: a bind that only picks the address a client connects from', () => {
  it('C, C++ and Python: no server; one that listens on port 0 is still one', async () => {
    const g = await analyze({
      'c.c': [
        'void c_client(void) {',
        '  struct sockaddr_in me = {0}, a = {0};',
        '  int fd = socket(AF_INET, SOCK_STREAM, 0);',
        '  me.sin_port = htons(0);',
        '  bind(fd, (struct sockaddr *)&me, sizeof me);',
        '  a.sin_port = htons(7100);',
        '  inet_pton(AF_INET, "192.0.2.20", &a.sin_addr);',
        '  connect(fd, (struct sockaddr *)&a, sizeof a);',
        '}',
      ].join('\n'),
      'cpp.cpp': [
        'using boost::asio::ip::tcp;',
        'void cpp_client(boost::asio::io_context& io) {',
        '  tcp::socket s(io);',
        '  s.open(tcp::v4());',
        '  s.bind(tcp::endpoint(boost::asio::ip::make_address("192.0.2.5"), 0));',
        '  s.connect(tcp::endpoint(boost::asio::ip::make_address("192.0.2.21"), 7101));',
        '}',
      ].join('\n'),
      'py.py': [
        'import socket',
        'def py_client():',
        '    s = socket.socket()',
        '    s.bind(("192.0.2.5", 6000))',
        '    s.connect(("192.0.2.22", 7102))',
        'def any_port():',
        '    s = socket.socket()',
        '    s.bind(("127.0.0.1", 0))',
        '    s.listen()',
      ].join('\n'),
    });
    assert.deepEqual(endsOf(g, 'c_client'), ['client tcp 192.0.2.20:7100']);
    assert.deepEqual(endsOf(g, 'cpp_client'), ['client tcp 192.0.2.21:7101']);
    assert.deepEqual(endsOf(g, 'py.py_client'), ['client tcp 192.0.2.22:7102']);
    assert.deepEqual(endsOf(g, 'py.any_port'), ['server tcp 127.0.0.1:0']);
  });
});
