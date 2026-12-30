import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, sourceFiles, walk } from '../src/core/analysis/analyze';
import {
  composeOverride,
  conflictsWith,
  containerPaths,
  effectiveCommand,
  findComposeFiles,
  planServices,
  runComposeTrace,
  type ComposeProject,
  type ComposeRunInput,
} from '../src/core/docker/compose';
import type { ProjectConfig } from '../src/core/config';
import { folderAmong } from '../src/core/files';
import { loadParsers } from '../src/core/analysis/extract';
import type { LiveUpdate } from '../src/core/runtime/live';
import { mirrorWorkspace, tracedCopy } from '../src/core/runtime/mirror';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { overlayIo, runEndpoints, runLinks } from '../src/core/runtime/runio';
import { MOUNT, PROBE_FUNCTIONS, ccShim, pyShim, runScript, setupScript, writeCodegraphDir } from '../src/core/runtime/shims';
import { parseTrace, type IoRow, type RunTrace } from '../src/core/runtime/trace';
import { PauseSession, type Pause } from '../src/core/runtime/pauses';
import { mergeTraces } from '../src/core/runtime/merge';
import { detectToolchain } from '../src/core/verify/toolchain';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const PAIR = path.join(ROOT, 'examples', 'compose/net-pair');
const PIPE = path.join(ROOT, 'examples', 'python/pipeline');
const tc = detectToolchain();
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `cc-compose-${name}-`));
const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const composeCli = has('docker', ['compose', 'version']);
const dockerUp = composeCli && has('docker', ['info']);
const python = ['python3', 'python'].find((p) => has(p, ['-c', 'import sys; assert sys.version_info >= (3, 8)']));
/** The shims are POSIX shell scripts: Linux containers run them, and `run.build` where there is a POSIX shell. */
const shims = process.platform !== 'win32';
const NO_SHIMS = 'the shims are POSIX shell scripts';
const shellcheck = has('shellcheck', ['--version']);
/** The C++ compiler finds this header (the network sample needs OpenSSL's). */
const hasHeader = (h: string) => !!tc.cxx && spawnSync(tc.cxx, ['-fsyntax-only', '-x', 'c++', '-'], { input: `#include <${h}>\n`, stdio: ['pipe', 'ignore', 'ignore'] }).status === 0;

async function analyze(dir: string) {
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const g = await session.analyze(files);
  return { g, files: sourceFiles(files, g) };
}

const sourcesOf = (dir: string) => sourceFiles(walk(dir).files, undefined);

const project: ComposeProject = {
  name: 'pair',
  services: {
    'node-b': { command: ['sh', '-c', 'make node-b && exec ../build/node-b'], volumes: [{ type: 'bind', source: PAIR, target: '/app' }], working_dir: '/app/src' },
    'node-a': { command: ['sh', '-c', 'make node-a && exec ../build/node-a'], volumes: [{ type: 'bind', source: PAIR, target: '/app' }] },
    baked: { build: { context: PAIR, dockerfile: 'docker/Dockerfile.image' }, command: ['./node-b'] },
    // a toolchain image (no COPY) with nothing mounted: nothing of the workspace inside
    tools: { build: { context: PAIR, dockerfile: 'docker/Dockerfile' } },
    // mounts only the config folder: no sources, runs as it is
    conf: { image: 'busybox', volumes: [{ type: 'bind', source: path.join(PAIR, 'cfg'), target: '/etc/pair' }] },
    db: { image: 'mariadb:11', volumes: [{ type: 'volume', source: 'data', target: '/var/lib/mysql' }] },
  },
};

describe('Compose: plan', () => {
  it('reads the compose files Compose would read', () => {
    assert.deepEqual(findComposeFiles(PAIR), [path.join(PAIR, 'compose.yaml')]);
    assert.deepEqual(findComposeFiles(PAIR, ['compose.image.yaml']), [path.join(PAIR, 'compose.image.yaml')]);
    assert.deepEqual(findComposeFiles(PAIR, ['nope.yaml']), []);
    const dir = tmp('files');
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n');
    fs.writeFileSync(path.join(dir, 'docker-compose.override.yml'), 'services: {}\n');
    assert.deepEqual(findComposeFiles(dir), [path.join(dir, 'docker-compose.yml'), path.join(dir, 'docker-compose.override.yml')]);
  });

  it('traces the services whose containers see workspace sources, mounted or copied in', () => {
    const { plans, skipped } = planServices(project, PAIR, { sources: sourcesOf(PAIR) });
    assert.deepEqual(
      plans.map((p) => [p.name, p.mounts.map((m) => `${m.rel || '.'}→${m.target}`), !!p.image, p.families]),
      [
        ['node-b', ['.→/app'], false, ['cc']],
        ['node-a', ['.→/app'], false, ['cc']],
        ['baked', [], true, ['cc']],
      ],
    );
    assert.deepEqual(skipped, []);
    const baked = plans.find((p) => p.name === 'baked')!;
    assert.equal(baked.image!.builds, true, 'compiles in its Dockerfile');
    assert.ok(baked.image!.tag.startsWith('codegraph-trace/pair-baked'));
    assert.ok(baked.roots.some((r) => r.rel === 'src' && r.target === '/src/src'), JSON.stringify(baked.roots));
    assert.deepEqual(
      planServices(project, PAIR, { only: ['node-a'] }).plans.map((s) => s.name),
      ['node-a'],
    );
  });

  it('takes what .codegraph.json says: source paths, pre-builds, services it has to explain', () => {
    const { plans, skipped } = planServices(project, PAIR, {
      sources: sourcesOf(PAIR),
      config: { sourcePath: { tools: '/work' }, build: { tools: 'make -C /work/src all' }, env: { tools: { CXX: 'g++' } }, services: ['db', 'conf', 'tools'] },
    });
    const tools = plans.find((p) => p.name === 'tools')!;
    assert.deepEqual(tools.mounts, [{ rel: '', target: '/work' }]);
    assert.equal(tools.prebuild, 'make -C /work/src all');
    assert.deepEqual(tools.env, { CXX: 'g++' });
    assert.deepEqual(skipped.map((s) => s.name).sort(), ['conf', 'db']);
    assert.match(skipped.find((s) => s.name === 'db')!.why, /sourcePath/);
  });

  it('tells a folder of the workspace whose name begins with two dots from one outside it', () => {
    const mounting = (source: string) => ({ services: { a: { command: ['./a'], volumes: [{ type: 'bind', source, target: '/app' }] } } }) as unknown as ComposeProject;
    const mounts = (source: string) => planServices(mounting(source), PAIR, { only: ['a'] }).plans.flatMap((p) => p.mounts.map((m) => m.rel));
    assert.deepEqual(mounts(path.join(PAIR, '..data')), ['..data']);
    assert.deepEqual(mounts(path.join(PAIR, '..', 'data')), []);
  });

  it('keeps services named like built-in object properties, in the plan and in the override', () => {
    // as `docker compose config` and `.codegraph.json` hand them over: parsed JSON
    const names = ['__proto__', 'constructor', 'toString'];
    const service = JSON.stringify({ command: ['./node-b'], volumes: [{ type: 'bind', source: PAIR, target: '/app' }] });
    const odd = JSON.parse(`{"name":"pair","services":{${names.map((n) => `${JSON.stringify(n)}:${service}`).join(',')}}}`) as ComposeProject;
    const config = JSON.parse('{"sourcePath":{"other":"/work"},"build":{"other":"make"},"env":{"other":{"CXX":"g++"}}}') as ProjectConfig['compose'];
    const { plans, skipped } = planServices(odd, PAIR, { sources: sourcesOf(PAIR), config });
    assert.deepEqual(skipped, []);
    assert.deepEqual(
      plans.map((p) => [p.name, p.mounts, p.prebuild, p.env]),
      names.map((n) => [n, [{ rel: '', target: '/app' }], undefined, undefined]),
      'no setting is read from an object’s built-in properties',
    );
    const ov = JSON.parse(JSON.stringify(composeOverride(plans, { mirror: '/mirror', codegraph: '/cg', maxEvents: 10, values: false }))) as {
      services: Record<string, { environment: Record<string, string> }>;
    };
    assert.deepEqual(Object.keys(ov.services), names);
    assert.deepEqual(
      Object.entries(ov.services).map(([n, s]) => [n, s.environment.CODE_GRAPH_SERVICE]),
      names.map((n) => [n, n]),
    );
  });

  it('combines entrypoint and command the way Docker does', () => {
    assert.deepEqual(effectiveCommand({ command: ['make', 'run'] }, { Entrypoint: ['/init'], Cmd: ['bash'] }), ['/init', 'make', 'run']);
    assert.deepEqual(effectiveCommand({ entrypoint: ['/x'] }, { Entrypoint: ['/init'], Cmd: ['bash'] }), ['/x']);
    assert.deepEqual(effectiveCommand({}, { Entrypoint: null, Cmd: ['bash'] }), ['bash']);
    assert.equal(effectiveCommand({}, {}), undefined);
  });

  it('finds containers of other projects holding a container name or host port it needs', () => {
    const p: ComposeProject = {
      name: 'shop',
      services: {
        api: { container_name: 'shop-api', ports: [{ target: 8000, published: '18080', protocol: 'tcp' }] },
        web: { ports: [{ target: 80, published: '18090-18091' }, { target: 53, published: '18053', protocol: 'udp' }] },
        free: { ports: [{ target: 9000 }] },
      },
    };
    const clashes = conflictsWith(p, [
      { name: 'shop-api', project: 'shop', ports: ['18080/tcp'] }, // its own: recreated by Compose
      { name: 'old-api', project: 'shop-copy', ports: ['18080/tcp', '18091/tcp'] },
      { name: 'dns', ports: ['18053/tcp'] }, // another protocol
      { name: 'shop-api-2', project: 'other', ports: [] },
    ]);
    assert.deepEqual(clashes, [
      { service: 'api', what: 'host port 18080/tcp', container: 'old-api', project: 'shop-copy' },
      { service: 'web', what: 'host port 18091/tcp', container: 'old-api', project: 'shop-copy' },
    ]);
    assert.deepEqual(conflictsWith(p, [{ name: 'shop-api', ports: [] }]), [{ service: 'api', what: 'the container name shop-api', container: 'shop-api', project: undefined }]);
  });

  it('maps container paths of Python traces back to the workspace', () => {
    const one = containerPaths('/work', [{ rel: '', target: '/work' }]);
    assert.equal(one('pipeline/runner.py'), 'pipeline/runner.py');
    const several = containerPaths('/', [
      { rel: '', target: '/src/' },
      { rel: 'src', target: '/src/src' },
    ]);
    assert.equal(several('src/src/link.cpp'), 'src/link.cpp');
    assert.equal(several('src/makefile'), 'makefile');
    assert.equal(several('opt/other.py'), 'opt/other.py');
  });

  it('writes an override Compose accepts: the traced copy replaces the mount, traced images are rebuilt', { skip: !composeCli }, () => {
    const dir = tmp('override');
    const mirror = path.join(dir, 'src');
    fs.mkdirSync(mirror);
    const merged = (file: string, plans: ReturnType<typeof planServices>['plans']) => {
      for (const p of plans) p.command = effectiveCommand(project.services[p.name] ?? {}, { Cmd: ['./node-b'] });
      const ov = composeOverride(plans, { mirror, codegraph: path.join(dir, 'cg'), maxEvents: 1000, values: true });
      const out = path.join(dir, 'override.json');
      fs.writeFileSync(out, JSON.stringify(ov));
      const r = spawnSync('docker', ['compose', '-f', path.join(PAIR, file), '-f', out, 'config', '--format', 'json'], { cwd: PAIR, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout) as ComposeProject;
    };
    const mounted = merged('compose.yaml', planServices({ name: 'net-pair', services: { 'node-b': project.services['node-b'], 'node-a': project.services['node-a'] } }, PAIR).plans);
    const b = mounted.services['node-b'];
    assert.deepEqual(
      b.volumes!.map((v) => [v.source, v.target]),
      [
        [mirror, '/app'],
        [path.join(dir, 'cg'), '/codegraph'],
      ],
    );
    assert.deepEqual(b.entrypoint, ['/codegraph/bin/cg-run']);
    assert.deepEqual(b.command, ['sh', '-c', 'make node-b && exec ../build/node-b']);
    assert.equal(b.environment!.CODE_GRAPH_TRACE, '/codegraph/trace/node-b/{host}-{pid}.jsonl');
    assert.equal(b.environment!.CODE_GRAPH_PY_ROOTS, '/app');
    assert.ok((mounted.services['node-a'] as Record<string, unknown>).depends_on, 'the rest of the service is kept');

    const image = { name: 'net-pair', services: { 'node-b': { build: { context: PAIR, dockerfile: 'docker/Dockerfile.image' }, command: ['./node-b'] } } };
    const baked = merged('compose.image.yaml', planServices(image, PAIR, { sources: sourcesOf(PAIR) }).plans).services['node-b'] as ComposeProject['services'][string] & {
      build: Record<string, unknown>;
    };
    assert.equal(baked.image, 'codegraph-trace/net-pair-node-b:latest');
    assert.equal(baked.build.context, mirror);
    assert.equal(baked.build.dockerfile, '.codegraph.Dockerfile');
    assert.deepEqual(baked.build.additional_contexts, { codegraph_trace: path.join(dir, 'cg') });
    assert.deepEqual(baked.entrypoint, ['/codegraph/bin/cg-run']);
  });
});

describe('Compose: what runs inside the container', { skip: !shims && NO_SHIMS }, () => {
  it('wraps exactly the compilers and interpreters that are there', () => {
    const dir = tmp('setup');
    const cg = path.join(dir, 'cg');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['svc'], cg);
    const bin = path.join(dir, 'fakebin');
    fs.mkdirSync(bin);
    const names = ['gcc', 'g++-12', 'x86_64-linux-gnu-gcc-13', 'aarch64-linux-gnu-g++', 'clang++-17', 'cc', 'python3.12', 'python3', 'gcc-ar', 'x86_64-linux-gnu-gcc-ar-13', 'ccache', 'clang-format', 'python3-config', 'make'];
    for (const n of names) fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n', { mode: 0o755 });
    // the tools the script itself needs, and nothing else
    const tools = path.join(dir, 'tools');
    fs.mkdirSync(tools);
    for (const t of ['mkdir', 'ln', 'cp']) fs.symlinkSync(spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim(), path.join(tools, t));
    const shims = path.join(dir, 'shims');
    const r = spawnSync('/bin/sh', [path.join(cg, 'bin', 'cg-setup'), shims], { env: { PATH: `${bin}:${tools}` }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(shims).sort(), ['aarch64-linux-gnu-g++', 'cc', 'clang++-17', 'g++-12', 'gcc', 'python3', 'python3.12', 'x86_64-linux-gnu-gcc-13']);
    assert.equal(fs.readlinkSync(path.join(shims, 'g++-12')), path.join(cg, 'bin', 'cg-cc'));
    assert.equal(fs.readlinkSync(path.join(shims, 'python3.12')), path.join(cg, 'bin', 'cg-py'));
  });

  it('wraps a compiler given by full path in CC / CXX', { skip: !tc.cxx }, () => {
    const dir = tmp('cxx');
    const cg = path.join(dir, 'cg');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['svc'], cg);
    const real = spawnSync('sh', ['-c', `command -v ${tc.cxx}`], { encoding: 'utf8' }).stdout.trim();
    const home = path.join(dir, 'shims');
    const r = spawnSync(path.join(cg, 'bin', 'cg-run'), ['sh', '-c', 'echo "$CXX"; command -v "$CXX"'], {
      env: { ...process.env, CXX: real, CODE_GRAPH_SHIM_HOME: home },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n'), [path.basename(real), path.join(home, path.basename(real))]);
  });

  it('writes -rpath as an RPATH, so libraries found there load theirs from there too', { skip: !(tc.cc && process.platform === 'linux') }, () => {
    const dir = tmp('rpath');
    const lib = path.join(dir, 'lib');
    fs.mkdirSync(lib);
    fs.writeFileSync(path.join(lib, 'b.c'), 'int b(void) { return 7; }\n');
    fs.writeFileSync(path.join(lib, 'a.c'), 'int b(void);\nint a(void) { return b() + 1; }\n');
    fs.writeFileSync(path.join(dir, 'main.c'), '#include <stdio.h>\nint a(void);\nint main(void) { printf("a=%d\\n", a()); return 0; }\n');
    const cg = path.join(dir, 'cg');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['svc'], cg);
    const env: NodeJS.ProcessEnv = { ...process.env, CODE_GRAPH_SHIM_HOME: path.join(dir, 'shims') };
    delete env.LD_LIBRARY_PATH;
    const sh = (cmd: string) => spawnSync(path.join(cg, 'bin', 'cg-run'), ['sh', '-c', cmd], { cwd: dir, env, encoding: 'utf8' });
    const b = sh(`cd lib && cc -shared -fPIC -o libb.so b.c && cc -shared -fPIC -o liba.so a.c -L. -lb && cd .. && cc -o app main.c -Llib -Wl,-rpath,${lib} -la`);
    assert.equal(b.status, 0, b.stderr);
    const r = spawnSync(path.join(dir, 'app'), [], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'a=8');
  });

  it('the probes the shim lets a shared library leave to the program are the ones cg_trace.h declares', () => {
    const header = fs.readFileSync(path.join(ROOT, 'runtime', 'c', 'cg_trace.h'), 'utf8');
    const declared = [...header.matchAll(/^CGT_IMPORT [\w ]+?\b(cgt_\w+)\(/gm)].map((m) => m[1]).sort();
    assert.deepEqual([...PROBE_FUNCTIONS].sort(), declared);
  });

  it('a shared library of the workspace links even with -z defs, its probes calling the program’s tracer', { skip: !(tc.cc && process.platform === 'linux') }, () => {
    const dir = tmp('zdefs');
    // what the instrumenter writes into a function of the library
    fs.writeFileSync(path.join(dir, 'a.c'), 'int a(void) { cgt_enter(0, 0); cgt_leave(0); return 1; }\n');
    fs.writeFileSync(path.join(dir, 'main.c'), 'int a(void);\nint main(void) { return a() == 1 ? 0 : 1; }\n');
    const cg = path.join(dir, 'cg');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['svc'], cg);
    const env: NodeJS.ProcessEnv = { ...process.env, CODE_GRAPH_SHIM_HOME: path.join(dir, 'shims') };
    const sh = (cmd: string) => spawnSync(path.join(cg, 'bin', 'cg-run'), ['sh', '-c', cmd], { cwd: dir, env, encoding: 'utf8' });
    const b = sh(`cc -shared -fPIC -Wl,-z,defs -o liba.so a.c && cc -o app main.c -L. -Wl,-rpath,${dir} -la`);
    assert.equal(b.status, 0, b.stderr);
    const trace = path.join(dir, 'run.jsonl');
    const r = spawnSync(path.join(dir, 'app'), [], { env: { ...env, CODE_GRAPH_TRACE: trace }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.statSync(trace).size > 0, 'the program wrote its trace');
  });

  it('on macOS a shared library leaves exactly the probes to be found when it is loaded', { skip: process.platform === 'win32' }, () => {
    const dir = tmp('darwin');
    const fake = path.join(dir, 'fake');
    fs.mkdirSync(fake);
    // a system that says it is macOS, and a compiler that prints what it is given
    fs.writeFileSync(path.join(fake, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fake, 'clang'), '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n', { mode: 0o755 });
    const cg = path.join(dir, 'cg');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['svc'], cg);
    const shims = path.join(dir, 'shims');
    fs.mkdirSync(shims);
    fs.symlinkSync(path.join(cg, 'bin', 'cg-cc'), path.join(shims, 'clang'));
    const run = (args: string[]) =>
      spawnSync(path.join(shims, 'clang'), args, { env: { PATH: `${shims}:${fake}:/usr/bin:/bin`, CODE_GRAPH_SHIM_DIRS: shims }, encoding: 'utf8' }).stdout.trim().split('\n');
    for (const flag of ['-dynamiclib', '-shared', '-bundle']) {
      const out = run([flag, '-o', 'liba.dylib', 'a.c']);
      assert.deepEqual(out.filter((a) => a.startsWith('-Wl,-U,')).sort(), PROBE_FUNCTIONS.map((f) => `-Wl,-U,_${f}`).sort(), flag);
      assert.ok(out.includes(path.join(cg, 'rt', 'cg_trace.h')), 'the probes declared');
      assert.ok(!out.some((a) => /cg_trace_c(?:pp)?\.o$/.test(a)), 'no tracer of its own');
    }
    assert.ok(!run(['-c', 'a.c']).some((a) => a.startsWith('-Wl,-U,')), 'a compile only: nothing to link');
  });

  it('builds with the project makefile through the shims and traces every program it starts', { skip: !(tc.cc && tc.cxx && has('make', ['--version']) && hasHeader('openssl/evp.h')) && 'needs make and the OpenSSL headers' }, async () => {
    const { g, files } = await analyze(PAIR);
    const dir = tmp('shim');
    const mirror = path.join(dir, 'src');
    const cg = path.join(dir, 'codegraph');
    const { functions } = await tracedCopy({ root: PAIR, graph: g, files, parsers: () => loadParsers(WASM), workDir: dir });
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['node-a', 'node-b'], cg);
    const env = { ...process.env, CODE_GRAPH_SHIM_HOME: path.join(dir, 'shims'), CODE_GRAPH_SERVICE: 'node-a' };
    // the service command, as the container would run it (make calls plain `g++`)
    const mk = spawnSync(path.join(cg, 'bin', 'cg-run'), ['sh', '-c', 'make node-a node-b'], { cwd: path.join(mirror, 'src'), env, encoding: 'utf8' });
    assert.equal(mk.status, 0, mk.stderr);
    assert.ok(fs.existsSync(path.join(cg, 'trace', 'node-a', '.compiled')), 'the shim saw the compiles');
    const run = (node: string) => {
      const p = spawn(`../build/${node}`, [], {
        cwd: path.join(mirror, 'src'),
        env: { ...process.env, CODE_GRAPH_TRACE: path.join(cg, 'trace', node, '{host}-{pid}.jsonl') },
        stdio: 'ignore',
        timeout: 60_000, // should it hang
      });
      return { p, ended: new Promise((resolve) => p.on('close', resolve)) };
    };
    const server = run('node-b');
    await run('node-a').ended; // tries again until the server listens, and ends once every message is answered
    server.p.kill('SIGTERM');
    await server.ended;
    const parts: { name: string; trace: RunTrace }[] = [];
    for (const node of ['node-a', 'node-b']) {
      const traces = fs.readdirSync(path.join(cg, 'trace', node)).filter((f) => f.endsWith('.jsonl'));
      assert.equal(traces.length, 1, `${node} wrote one trace`);
      const tr = parseTrace(fs.readFileSync(path.join(cg, 'trace', node, traces[0]), 'utf8'), g, { functions });
      assert.equal(tr.exe, node);
      assert.ok(tr.clock?.mono && tr.clock.wall, 'clock anchors in the header');
      assert.match(traces[0], new RegExp(`^.+-${tr.pid}\\.jsonl$`));
      parts.push({ name: node, trace: tr });
    }
    const m = mergeTraces(parts, g, { command: 'test' });
    const ran = new Set(m.spans.fn.map((f) => m.fns[f]?.id ?? ''));
    assert.ok([...ran].some((id) => id.endsWith('Client::run')) && [...ran].some((id) => id.endsWith('Server::run')), 'both roles ran');
    assert.ok(m.threads.some((t) => t.name.startsWith('node-a · ')) && m.threads.some((t) => t.name.startsWith('node-b · ')));
  });

  it('traces Python however it is started: through the shim, by full path, never twice', { skip: !python }, async () => {
    const { g } = await analyze(PIPE);
    const dir = tmp('py');
    const work = path.join(dir, 'work');
    mirrorWorkspace(PIPE, work);
    const cg = path.join(dir, 'codegraph');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['shim', 'full', 'other'], cg);
    const real = spawnSync('sh', ['-c', `command -v ${python}`], { encoding: 'utf8' }).stdout.trim();
    const runIn = (svc: string, cmd: string[]) =>
      spawnSync(path.join(cg, 'bin', 'cg-run'), cmd, {
        cwd: work,
        env: {
          ...process.env,
          CODE_GRAPH_SHIM_HOME: path.join(dir, 'shims'),
          CODE_GRAPH_TRACE: path.join(cg, 'trace', svc, '{host}-{pid}.jsonl'),
          CODE_GRAPH_PY_ROOTS: work,
          CODE_GRAPH_SERVICE: svc,
        },
        encoding: 'utf8',
        timeout: 60_000,
      });
    for (const [svc, cmd] of [
      ['shim', [python!, 'main.py', '--seconds', '0.3']],
      ['full', [real, 'main.py', '--seconds', '0.3']],
      ['other', [python!, '-c', 'import json; print(json.dumps([1]))']],
    ] as [string, string[]][]) {
      const r = runIn(svc, cmd);
      assert.equal(r.status, 0, `${svc}: ${r.stderr}`);
    }
    for (const svc of ['shim', 'full']) {
      const traces = fs.readdirSync(path.join(cg, 'trace', svc)).filter((f) => f.endsWith('.jsonl'));
      assert.equal(traces.length, 1, `${svc}: one trace (${traces.join(', ')})`);
      const text = fs.readFileSync(path.join(cg, 'trace', svc, traces[0]), 'utf8');
      const head = JSON.parse(text.slice(0, text.indexOf('\n'))) as { root: string };
      const tr = parseTrace(text, g, { mapFile: containerPaths(head.root, [{ rel: '', target: work }]) });
      const ran = new Set(tr.spans.fn.map((f) => tr.fns[f]?.id ?? ''));
      for (const fn of ['Runner.start', 'SensorSource.read', 'detect_spikes']) assert.ok([...ran].some((id) => id.endsWith(fn)), `${svc}: ${fn} ran`);
      assert.ok(tr.threads.length >= 3, `${svc}: the pump and worker threads`);
    }
    assert.deepEqual(fs.readdirSync(path.join(cg, 'trace', 'other')), [], 'no trace for Python that never ran workspace code');
  });

  it('hands Python each option and argument as given: spaces, commas, wildcards, quotes', { skip: !python }, () => {
    const dir = tmp('pyargs');
    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'main.py'), 'import json\nimport sys\n\n\ndef main():\n    print(json.dumps([sys.argv[1:], sys.warnoptions, sys.flags.dev_mode]))\n\n\nmain()\n');
    const cg = path.join(dir, 'codegraph');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['svc'], cg);
    const r = spawnSync(path.join(cg, 'bin', 'cg-run'), [python!, '-X', 'dev', '-W', 'ignore:a message, with spaces', 'main.py', 'one arg', '*', "it's"], {
      cwd: work,
      env: {
        ...process.env,
        CODE_GRAPH_SHIM_HOME: path.join(dir, 'shims'),
        CODE_GRAPH_TRACE: path.join(cg, 'trace', 'svc', '{host}-{pid}.jsonl'),
        CODE_GRAPH_PY_ROOTS: work,
        CODE_GRAPH_SERVICE: 'svc',
      },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    const [args, warnings, dev] = JSON.parse(r.stdout.trim().split('\n').pop()!) as [string[], string[], boolean];
    assert.deepEqual(args, ['one arg', '*', "it's"]);
    assert.ok(warnings.includes('ignore:a message, with spaces'), JSON.stringify(warnings));
    assert.equal(dev, true);
    assert.equal(fs.readdirSync(path.join(cg, 'trace', 'svc')).filter((f) => f.endsWith('.jsonl')).length, 1, 'traced');
  });

  it('works from a folder whose path holds spaces and quotes, as VS Code’s own storage on macOS (Application Support)', { skip: !tc.cc && 'no C compiler' }, () => {
    const dir = path.join(tmp('spaces'), 'Application Support', "it's here");
    fs.mkdirSync(dir, { recursive: true });
    // what the instrumenter writes into a function
    fs.writeFileSync(path.join(dir, 'main.c'), 'int twice(int n) { cgt_enter(0, 0); cgt_leave(0); return 2 * n; }\nint main(void) { return twice(2) == 4 ? 0 : 1; }\n');
    const cg = path.join(dir, 'codegraph');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), ['local'], cg);
    const env: NodeJS.ProcessEnv = { ...process.env, CODE_GRAPH_SHIM_HOME: path.join(cg, 'shims'), CODE_GRAPH_SERVICE: 'local' };
    const b = spawnSync(path.join(cg, 'bin', 'cg-run'), ['sh', '-c', 'cc -o app main.c'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(b.status, 0, b.stderr);
    assert.ok(fs.existsSync(path.join(cg, 'trace', 'local', '.compiled')), `compiled through the shim:\n${b.stderr}`);
    const trace = path.join(dir, 'run.jsonl');
    const r = spawnSync(path.join(dir, 'app'), [], { env: { ...env, CODE_GRAPH_TRACE: trace }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.statSync(trace).size > 0, 'linked with the tracer, which wrote the trace');
  });

  it('every script reads as POSIX sh to ShellCheck, seen at the mount or at a folder of the host with spaces', { skip: !shellcheck && 'ShellCheck is not installed (python -m pip install -r scripts/lint/requirements.txt)' }, () => {
    // the image's own /bin/sh runs them (dash, BusyBox ash, bash …), and the host's for run.build
    for (const base of [MOUNT, '/Users/me/Library/Application Support/Code/User/workspaceStorage/0a1b/run/codegraph']) {
      for (const [name, text] of [['cg-cc', ccShim(base)], ['cg-py', pyShim(base)], ['cg-setup', setupScript(base)], ['cg-run', runScript(base)]]) {
        const r = spawnSync('shellcheck', ['--shell=sh', '--format=gcc', '-'], { input: text, encoding: 'utf8' });
        assert.equal(r.status, 0, `${name} at ${base}:\n${r.stdout}${r.stderr}`);
      }
    }
  });
});

// Real containers: slow (builds the sample images), so only where asked for (CI sets it).
describe('Compose: a run that does not come to start anything', { skip: !shims && 'docker is stood in for by a shell script' }, () => {
  /** A run with a docker that knows one service, and what that was asked. */
  async function asked(ps: number, more: Partial<ComposeRunInput> = {}) {
    const dir = tmp('stand-in');
    fs.writeFileSync(path.join(dir, 'app.py'), 'print(1)\n');
    const file = path.join(dir, 'compose.yaml');
    const service = { image: 'python', entrypoint: ['python'], command: ['app.py'], volumes: [{ type: 'bind', source: dir, target: '/srv' }] };
    fs.writeFileSync(file, JSON.stringify({ name: 'one', services: { app: service } }));
    const docker = path.join(dir, 'docker');
    fs.writeFileSync(
      docker,
      `#!/bin/sh\ncd "$(dirname "$0")" || exit 9\necho "$*" >> asked\ncase "$*" in\n  *" config "*) cat compose.yaml ;;\n  version*) echo 1 ;;\n  compose*" ps "*) echo "no answer" >&2; exit ${ps} ;;\nesac\n`,
      { mode: 0o755 },
    );
    const { g, files } = await analyze(dir);
    const r = await runComposeTrace({
      root: dir,
      graph: g,
      files,
      composeFiles: [file],
      docker,
      runtimeDir: path.join(ROOT, 'runtime'),
      workDir: tmp('stand-in-work'),
      parsers: () => loadParsers(WASM),
      timeoutMs: 2000,
      startTimeoutMs: 2000,
      maxEvents: 1000,
      values: true,
      ...more,
    });
    const words = new Set(fs.readFileSync(path.join(dir, 'asked'), 'utf8').split(/\s+/));
    return { r, touched: ['up', 'stop', 'rm', 'down'].filter((w) => words.has(w)) };
  }

  it('leaves the project alone when Compose does not say what of it is up', async () => {
    const { r, touched } = await asked(1);
    assert.deepEqual(touched, []);
    assert.ok(r.notes.includes('docker compose ps: no answer'), r.notes.join('\n'));
  });

  it('starts nothing once it was stopped, however early that was', async () => {
    const { r, touched } = await asked(0, { finish: AbortSignal.abort() });
    assert.deepEqual(touched, []);
    assert.ok(r.notes.includes('stopped by you'), r.notes.join('\n'));
  });

  it('else starts it, and takes it down again', async () => {
    assert.deepEqual((await asked(0)).touched, ['up', 'down']);
  });
});

describe('Compose: Run & Trace with Docker', { skip: !(dockerUp && process.env.CODE_GRAPH_DOCKER_TEST === '1') }, () => {
  // as in the editor: what is built for a workspace stays for its next run
  const built = tmp('docker-built');
  const traceIt = async (root: string, composeFiles: string[], extra: Partial<ComposeRunInput> = {}) => {
    const { g, files } = await analyze(root);
    const lines: string[] = [];
    const r = await runComposeTrace({
      root,
      graph: g as CodeGraph,
      files,
      composeFiles,
      runtimeDir: path.join(ROOT, 'runtime'),
      workDir: tmp('docker'),
      buildDir: folderAmong(built, root),
      parsers: () => loadParsers(WASM),
      timeoutMs: 30_000,
      startTimeoutMs: 600_000,
      maxEvents: 200_000,
      values: true,
      log: (l) => lines.push(l),
      ...extra,
    });
    assert.ok(r.ok, [...r.notes, ...lines.slice(-60)].join('\n'));
    return { r, tr: r.trace!, lines, g: g as CodeGraph };
  };
  const ranFns = (tr: RunTrace) => new Set(tr.spans.fn.map((f) => tr.fns[f]?.id ?? ''));

  it('traces both nodes of the sample in their containers, on one timeline (workspace mounted, built at start)', async () => {
    const updates: LiveUpdate[] = [];
    const { tr, lines, g } = await traceIt(PAIR, [path.join(PAIR, 'compose.yaml')], { live: (u) => updates.push(u) });
    // followed live while it ran: both containers' threads, where they were
    const procs = new Set(updates.flatMap((u) => u.threads.map((t) => t.proc)));
    assert.ok(procs.has('node-a') && procs.has('node-b'), `live updates from both containers (${[...procs].join(', ')}, ${updates.length} updates)`);
    assert.ok(updates.some((u) => u.stacks.some((st) => st.fns.length)), 'stacks while it ran');
    assert.deepEqual(tr.procs?.map((p) => p.name).sort(), ['node-a', 'node-b']);
    assert.equal(tr.procs?.find((p) => p.name === 'node-a')?.exit.code, 0, lines.slice(-30).join('\n'));
    const ran = ranFns(tr);
    for (const fn of ['Client::run', 'Client::readAcks', 'Server::serve', 'Message::verify']) assert.ok([...ran].some((id) => id.endsWith(fn)), fn);
    assert.ok(tr.threads.length >= 4, 'main and a worker thread in each container');
    // what they talked to: node-a's connection, taken by node-b's server; the configuration each read, by its
    // workspace path
    const eps = runEndpoints(tr);
    const names = eps.map((e) => `${e.role} ${e.label} [${e.procs.map((p) => tr.procs?.[p]?.name).join(',')}]`).join('; ');
    assert.ok(eps.some((e) => e.role === 'client' && e.label === '198.51.100.20:7000'), names);
    assert.ok(eps.some((e) => e.role === 'server' && e.port === '7000'), names);
    assert.ok(eps.some((e) => e.role === 'file' && e.label === 'cfg/node-a.conf'), names);
    assert.equal(runLinks(tr, eps).length, 1, names);
    const o = overlayIo(g, tr);
    const across = o.relations.filter((x) => x.via === 'runtime' && x.kind === 'net' && !x.from.startsWith('net:') && !x.to.startsWith('net:'));
    assert.ok(
      across.some((x) => x.from.endsWith('Link::sendLine') && x.to.endsWith('Link::readLine')),
      across.map((x) => `${x.from} → ${x.to}`).join('; '),
    );
  });

  it('traces programs compiled while the image is built (multi-stage Dockerfile, nothing mounted)', async () => {
    const { tr, lines } = await traceIt(PAIR, [path.join(PAIR, 'compose.image.yaml')]);
    assert.deepEqual(tr.procs?.map((p) => p.name).sort(), ['node-a', 'node-b']);
    assert.equal(tr.procs?.find((p) => p.name === 'node-a')?.exit.code, 0, lines.slice(-30).join('\n'));
    const ran = ranFns(tr);
    for (const fn of ['Client::run', 'Server::serve']) assert.ok([...ran].some((id) => id.endsWith(fn)), fn);
  });

  it('pairs connections between containers across languages, and sees the sockets of C extensions where it can build libcg_io', async () => {
    // a C server, and the same Python client in an image with a compiler (gcc) and in one without (python-slim);
    // the client also connects through the C library by itself, as a C extension (a database driver) would
    const dir = tmp('io-pair');
    fs.mkdirSync(path.join(dir, 'out'));
    fs.writeFileSync(path.join(dir, 'out', '.keep'), '');
    fs.writeFileSync(
      path.join(dir, 'server.c'),
      `#include <arpa/inet.h>
#include <stdio.h>
#include <sys/socket.h>
#include <unistd.h>

static void handle(int c) {
  char buf[64];
  ssize_t n = recv(c, buf, sizeof buf, 0);
  if (n > 0) send(c, "ok", 2, 0);
  FILE *f = fopen("out/served.txt", "a");
  if (f) {
    fprintf(f, "%d\\n", (int)n);
    fclose(f);
  }
}

int main(void) {
  int l = socket(AF_INET, SOCK_STREAM, 0);
  int one = 1;
  setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_ANY);
  a.sin_port = htons(7400);
  bind(l, (struct sockaddr *)&a, sizeof a);
  listen(l, 8);
  for (int i = 0; i < 4; i++) {
    int c = accept(l, NULL, NULL);
    handle(c);
    close(c);
  }
  return 0;
}
`,
    );
    fs.writeFileSync(
      path.join(dir, 'client.py'),
      `import ctypes
import socket
import struct
import sys
import time


def talk(host, port):
    for _ in range(300):
        try:
            s = socket.create_connection((host, port))
            break
        except OSError:
            time.sleep(0.1)
    s.sendall(b"hello")
    s.recv(64)
    s.close()


def c_ext_talk(host, port):
    libc = ctypes.CDLL(None, use_errno=True)
    ip = socket.gethostbyname(host)
    addr = struct.pack("=H", socket.AF_INET) + struct.pack("!H", port) + socket.inet_aton(ip) + bytes(8)
    fd = libc.socket(socket.AF_INET, socket.SOCK_STREAM, 0)
    libc.connect(fd, ctypes.create_string_buffer(addr, len(addr)), len(addr))
    libc.send(fd, b"cext", 4, 0)
    buf = ctypes.create_string_buffer(64)
    libc.recv(fd, buf, 64, 0)
    libc.close(fd)


def main():
    talk("srv", 7400)
    c_ext_talk("srv", 7400)
    with open("out/%s.txt" % sys.argv[1], "w") as f:
        f.write("done")


if __name__ == "__main__":
    main()
`,
    );
    const file = path.join(dir, 'compose.yaml');
    const mount = { volumes: ['.:/w'], working_dir: '/w' };
    fs.writeFileSync(
      file,
      JSON.stringify({
        services: {
          srv: { image: 'gcc:13', ...mount, command: ['sh', '-c', 'cc -O0 -o /tmp/server server.c && exec /tmp/server'] },
          cli: { image: 'gcc:13', ...mount, command: ['python3', 'client.py', 'cli'] },
          slim: { image: 'python:3.12-slim', ...mount, command: ['python', 'client.py', 'slim'] },
        },
      }),
    );
    const { tr, g } = await traceIt(dir, [file]);
    assert.deepEqual(tr.procs?.map((p) => p.name).sort(), ['cli', 'slim', 'srv']);
    const eps = runEndpoints(tr);
    const names = eps.map((e) => `${e.role} ${e.label} [${e.procs.map((p) => tr.procs?.[p]?.name).join(',')}]`).join('; ');
    const client = eps.find((e) => e.role === 'client' && e.label === 'srv:7400');
    assert.deepEqual(client?.procs.map((p) => tr.procs![p].name).sort(), ['cli', 'slim'], names);
    assert.ok(eps.some((e) => e.role === 'server' && e.port === '7400' && e.procs.length === 1), names);
    for (const f of ['out/served.txt', 'out/cli.txt', 'out/slim.txt']) assert.ok(eps.some((e) => e.role === 'file' && e.label === f), `${f}: ${names}`);
    assert.equal(runLinks(tr, eps).length, 1, names);
    // the connection made through the C library: seen where libcg_io.so was built (gcc image), not without it
    const procOfRow = (r: IoRow) => tr.procs![tr.io!.eps[r[3]].proc!].name;
    const cext = tr.io!.rows.filter((r) => tr.fns[r[0]]?.name === 'c_ext_talk');
    assert.deepEqual([...new Set(cext.map(procOfRow))], ['cli'], cext.map((r) => `${procOfRow(r)} ${r[2]}`).join(', '));
    assert.ok(cext.some((r) => r[2] === 'send' && r[5] === 4));
    // across the languages: the Python function that sent → the C function that received
    const o = overlayIo(g, tr);
    const across = o.relations.filter((x) => x.via === 'runtime' && x.kind === 'net' && !x.from.startsWith('net:') && !x.to.startsWith('net:'));
    assert.ok(
      across.some((x) => x.from === 'py:client.py:talk' && x.to === 'cc:handle@server.c'),
      across.map((x) => `${x.from} → ${x.to}`).join('; '),
    );
  });

  it('hooks stop the programs in their containers, C and Python alike, and the run goes on when resumed', async () => {
    // a C server and a Python client in two containers: the client stops at its hook before it connects, then the
    // server at its own when the connection comes
    const dir = tmp('hook-pair');
    fs.writeFileSync(
      path.join(dir, 'server.c'),
      `#include <arpa/inet.h>
#include <stdio.h>
#include <sys/socket.h>
#include <unistd.h>

static int handle(int c, int nth) {
  char buf[64];
  ssize_t n = recv(c, buf, sizeof buf, 0);
  if (n > 0) send(c, "ok", 2, 0);
  return nth;
}

int main(void) {
  int l = socket(AF_INET, SOCK_STREAM, 0);
  int one = 1;
  setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_ANY);
  a.sin_port = htons(7401);
  bind(l, (struct sockaddr *)&a, sizeof a);
  listen(l, 8);
  for (int i = 0; i < 2; i++) {
    int c = accept(l, NULL, NULL);
    printf("served %d\\n", handle(c, i));
    close(c);
  }
  return 0;
}
`,
    );
    fs.writeFileSync(
      path.join(dir, 'client.py'),
      `import socket
import time


def talk(host, port, word):
    for _ in range(300):
        try:
            s = socket.create_connection((host, port))
            break
        except OSError:
            time.sleep(0.1)
    s.sendall(word.encode())
    s.recv(64)
    s.close()


def main():
    for word in ["first", "second"]:
        talk("srv", 7401, word)
    print("client done")


if __name__ == "__main__":
    main()
`,
    );
    const file = path.join(dir, 'compose.yaml');
    const mount = { volumes: ['.:/w'], working_dir: '/w' };
    fs.writeFileSync(
      file,
      JSON.stringify({
        services: {
          srv: { image: 'gcc:13', ...mount, command: ['sh', '-c', 'cc -O0 -o /tmp/server server.c && exec /tmp/server'] },
          cli: { image: 'python:3.12-slim', ...mount, command: ['python', '-u', 'client.py'] },
        },
      }),
    );
    const { g, files } = await analyze(dir);
    const seen: Pause[] = [];
    const pauses: PauseSession = new PauseSession({
      graph: g as CodeGraph,
      hooks: [
        { id: 'c', fn: 'cc:handle@server.c', when: 'nth == 1' },
        { id: 'py', fn: 'py:client.py:talk', when: 'word has "fir"' },
      ],
      onChange: (st) => {
        const fresh = st.paused.filter((p) => p.why === 'hook' && !seen.some((x) => x.key === p.key));
        if (!fresh.length) return;
        seen.push(...fresh);
        setTimeout(() => pauses.resume(), 700);
      },
    });
    const lines: string[] = [];
    const r = await runComposeTrace({
      root: dir,
      graph: g as CodeGraph,
      files,
      composeFiles: [file],
      runtimeDir: path.join(ROOT, 'runtime'),
      workDir: tmp('docker'),
      parsers: () => loadParsers(WASM),
      timeoutMs: 30_000,
      startTimeoutMs: 600_000,
      maxEvents: 200_000,
      values: true,
      log: (l) => lines.push(l),
      pauses,
    });
    assert.ok(r.ok, [...r.notes, ...lines.slice(-60)].join('\n'));
    assert.deepEqual(
      seen.map((p) => `${p.proc} ${p.lang} ${p.hook} ${p.fn}`),
      ['cli python py py:client.py:talk', 'srv c c cc:handle@server.c'],
      lines.slice(-40).join('\n'),
    );
    const [py, c] = seen;
    assert.ok(py.args?.some((a) => a[0] === 'word' && a[2].includes('first')), JSON.stringify(py.args));
    assert.equal(py.from, 'py:client.py:main');
    assert.ok(py.frames?.length, 'Python: the stopped frame and its locals');
    assert.ok(c.args?.some((a) => a[0] === 'nth' && a[2] === '1'), JSON.stringify(c.args));
    assert.ok(lines.some((l) => /client done/.test(l)) && lines.some((l) => /served 1/.test(l)), lines.slice(-30).join('\n'));
    assert.ok(r.notes.some((n) => /stopped by hooks 2×/.test(n)), r.notes.join('; '));
  });

  it('traces a Python service, started by name or by full path; services without workspace code run as they are', async () => {
    const { tr } = await traceIt(PIPE, [path.join(PIPE, 'compose.yaml')]);
    assert.deepEqual(tr.procs?.map((p) => p.name), ['pipeline']);
    assert.ok([...ranFns(tr)].some((id) => id.endsWith('Runner.start')));

    const dir = tmp('pyfull');
    const file = path.join(dir, 'compose.yaml');
    fs.writeFileSync(
      file,
      JSON.stringify({
        services: {
          app: {
            image: 'python:3.12-slim',
            volumes: [{ type: 'bind', source: PIPE, target: '/srv/app' }],
            working_dir: '/srv/app',
            command: ['/usr/local/bin/python', 'main.py', '--seconds', '1'],
          },
          helper: { image: 'python:3.12-slim', command: ['python', '-c', 'print("helper ran")'] },
        },
      }),
    );
    const { r, tr: full, lines } = await traceIt(PIPE, [file]);
    assert.deepEqual(full.procs?.map((p) => p.name), ['app']);
    assert.ok([...ranFns(full)].some((id) => id.endsWith('SensorSource.read')));
    assert.ok(lines.some((l) => l.includes('helper ran')), 'the helper still ran');
    assert.ok(!r.notes.some((n) => n.startsWith('helper')), r.notes.join('\n'));
  });

  it('starts a project that was running again as it was, and stops early on containers of another project in the way', async () => {
    const dir = tmp('running');
    fs.writeFileSync(path.join(dir, 'app.py'), 'import time\n\n\ndef tick(n):\n    return n + 1\n\n\nn = 0\nwhile True:\n    n = tick(n)\n    time.sleep(0.05)\n');
    const file = path.join(dir, 'compose.yaml');
    const pname = path.basename(dir).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const compose = (ports?: string[]) =>
      fs.writeFileSync(
        file,
        JSON.stringify({
          name: pname,
          services: {
            app: { image: 'python:3.12-slim', volumes: ['./:/srv'], working_dir: '/srv', command: ['python', 'app.py'], ...(ports ? { ports } : {}) },
            side: { image: 'python:3.12-slim', command: ['sleep', 'infinity'] },
          },
        }),
      );
    const dc = (...args: string[]) => spawnSync('docker', ['compose', '-p', pname, '-f', file, ...args], { cwd: dir, encoding: 'utf8' });
    const states = () => Object.fromEntries(dc('ps', '-a', '--format', '{{.Service}} {{.State}}').stdout.trim().split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]));
    try {
      compose();
      assert.equal(dc('up', '-d').status, 0);
      const sideBefore = dc('ps', '-q', 'side').stdout.trim();
      let asked: string[] = [];
      const { r, tr } = await traceIt(dir, [file], { timeoutMs: 3000, confirmRecreate: async (up) => ((asked = up), true) });
      assert.deepEqual(asked.sort(), ['app', 'side']);
      assert.ok([...ranFns(tr)].some((id) => id.endsWith('tick')));
      // back as before: the original app (no tracing), the side container the same one
      assert.deepEqual(states(), { app: 'running', side: 'running' });
      const env = spawnSync('docker', ['inspect', '--format', '{{json .Config.Env}}', dc('ps', '-q', 'app').stdout.trim()], { encoding: 'utf8' }).stdout;
      assert.ok(!env.includes('CODE_GRAPH_TRACE'), env);
      assert.equal(dc('ps', '-q', 'side').stdout.trim(), sideBefore);
      assert.ok(r.notes.some((n) => n.includes('started again as before the trace')), r.notes.join('\n'));
      dc('down', '-t', '1');

      // a container of another project holding the host port: said before anything is built or started
      const holder = `cg-port-holder-${process.pid}`;
      spawnSync('docker', ['run', '-d', '--rm', '--name', holder, '-p', '18089:80', 'python:3.12-slim', 'sleep', 'infinity'], { stdio: 'ignore' });
      try {
        compose(['18089:8000']);
        const { g, files } = await analyze(dir);
        const r2 = await runComposeTrace({
          root: dir,
          graph: g as CodeGraph,
          files,
          composeFiles: [file],
          runtimeDir: path.join(ROOT, 'runtime'),
          workDir: tmp('docker'),
          parsers: () => loadParsers(WASM),
          timeoutMs: 3000,
          startTimeoutMs: 60_000,
          maxEvents: 1000,
          values: false,
        });
        assert.equal(r2.ok, false);
        assert.ok(r2.notes.some((n) => n.startsWith(`app: host port 18089/tcp is taken by the running container ${holder}`)), r2.notes.join('\n'));
        assert.deepEqual(states(), {});
      } finally {
        spawnSync('docker', ['rm', '-f', holder], { stdio: 'ignore' });
      }
    } finally {
      dc('down', '-t', '1');
    }
  });
});
