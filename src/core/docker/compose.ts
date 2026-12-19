/**
 * Run & Trace with Docker Compose: the project's own containers, network and builds, traced.
 *
 * Programs that talk to each other (a client and its server, nodes of a protocol) only run together,
 * often only inside the network their compose file sets up. This runs that compose project with an
 * override instead of a separate setup. A service is traced when its container sees workspace
 * sources; whatever it builds, it builds from a traced copy of the workspace (probes in its C/C++
 * sources), with every compiler and Python interpreter wrapped:
 *
 *   mounted     a service that mounts the workspace (`- ./:/app`) gets the copy mounted there instead
 *   image       a service whose image copies workspace files in (`COPY . .`, then maybe `RUN make`) is
 *               built from the copy, with the shims inserted before the first COPY of each build stage
 *   configured  `.codegraph.json` says where the workspace is in a container, or what to build first
 *
 * Its command runs under /codegraph/bin/cg-run (compilers wrapped for builds at start, every Python
 * process traced). Every traced process writes /codegraph/trace/<service>/<host>-<pid>.jsonl; when
 * the programs end (or after the time limit) the project is stopped and taken down, and the traces
 * are merged into one timeline with each container's threads as lanes. Services that see no
 * workspace source (a database, a proxy) run as they are. The workspace itself is never touched.
 *
 * Needs the docker CLI with Compose v2 (2.17+ for image builds) talking to the local engine.
 * Node-only; no vscode import.
 */
import { spawn } from 'child_process';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { ProjectConfig } from '../config';
import { endedByStop, signalName } from '../runtime/ending';
import { analyzeDockerfile, copiedBy, traceDockerfile, type DockerfileCopy } from './dockerfile';
import { LiveTail, type LiveUpdate } from '../runtime/live';
import { heldNote, type PauseSession } from '../runtime/pauses';
import type { Parsers } from '../analysis/extract';
import { instrumentSources } from '../runtime/instrument';
import { mirrorWorkspace } from '../runtime/mirror';
import type { CodeGraph, Diagnostic } from '../analysis/model';
import { MOUNT, ownIoFunctions, writeCodegraphDir } from '../runtime/shims';
import { parseTrace, traceDiagnostics, type RunTrace } from '../runtime/trace';
import { mergeTraces } from '../runtime/merge';
import { parseCompilerOutput, placeElsewhere, run } from '../verify/verify';
import { lookup, table } from '../../shared/table';

export { mirrorWorkspace };

import { COMPOSE_FILES, findComposeFiles } from './composeenv';

export { COMPOSE_FILES, findComposeFiles };
const BUILD_CONTEXT = 'codegraph_trace';

export interface ComposeVolume {
  type: string;
  source?: string;
  target: string;
  read_only?: boolean;
  bind?: Record<string, unknown>;
}

export interface ComposeBuild {
  context?: string;
  dockerfile?: string;
  dockerfile_inline?: string;
  target?: string;
}

export interface ComposeService {
  image?: string;
  build?: ComposeBuild;
  command?: string[] | null;
  entrypoint?: string[] | null;
  working_dir?: string;
  volumes?: ComposeVolume[];
  environment?: Record<string, string | null>;
  hostname?: string;
  container_name?: string;
  /** The signal `docker stop` sends (default SIGTERM; an image's STOPSIGNAL otherwise). */
  stop_signal?: string;
  ports?: { target?: number; published?: string | number; host_ip?: string; protocol?: string }[];
}

export interface ComposeProject {
  name: string;
  services: Record<string, ComposeService>;
}

/** How one service is traced. */
export interface ServicePlan {
  name: string;
  /** Workspace folders the container sees: copy mounted at `target` (`rel` '' = the workspace). */
  mounts: { rel: string; target: string; bind?: Record<string, unknown> }[];
  /**
   * Its image copies workspace files in: rebuilt from the traced copy. `copies` are workspace-relative;
   * `builds`: a stage compiles after copying (the shims go in there).
   */
  image?: { contextRel: string; dockerfile?: string; inline?: string; copies: DockerfileCopy[]; builds: boolean; tag: string };
  /** `.codegraph.json` compose.build: run in the container before its own command. */
  prebuild?: string;
  env?: Record<string, string>;
  /** Container paths that hold workspace files: Python roots, and error paths mapped back. */
  roots: { rel: string; target: string }[];
  /** Which kinds of workspace sources the container sees. */
  native: boolean;
  python: boolean;
  /** Entry point wrapped by cg-run (false when nothing says what the container runs). */
  wrap: boolean;
  /** [entrypoint…, command…] it runs, for wrapped services. */
  command?: string[];
  /** The service's own `stop_signal`: the runtimes take it as a stop, like SIGTERM (see core/runtime/ending.ts). */
  stopSignal?: string;
}

export interface SourceFile {
  rel: string;
  lang: 'c' | 'cpp' | 'python';
}

/** The workspace's main compose file (for showing the Compose button), if any. */
export function findComposeFile(root: string, setting?: string): string | undefined {
  return findComposeFiles(root, setting ? [setting] : undefined)[0];
}

const fileArgs = (files: string[], profiles: string[] = []) => [...files.flatMap((f) => ['-f', f]), ...profiles.flatMap((p) => ['--profile', p])];

/** `docker compose config`: the project as Compose resolves it (paths absolute, defaults filled in). */
export async function composeConfig(docker: string, files: string[], o: { profiles?: string[]; signal?: AbortSignal } = {}): Promise<ComposeProject> {
  const cwd = path.dirname(files[0]);
  const r = await run(docker, ['compose', ...fileArgs(files, o.profiles), 'config', '--format', 'json'], { cwd, timeoutMs: 60_000, signal: o.signal });
  if (r.error) throw new Error(/ENOENT/.test(r.error) ? `${docker} not found — Run & Trace with Docker Compose needs the docker CLI` : r.error);
  if (r.code !== 0) {
    const msg = r.stderr.trim().split('\n').pop() ?? '';
    throw new Error(/is not a docker command|unknown (shorthand )?flag|unknown command/.test(r.stderr) ? 'Docker Compose v2 is needed (`docker compose`)' : `docker compose config: ${msg}`);
  }
  const p = JSON.parse(r.stdout) as ComposeProject;
  p.services ??= {};
  return p;
}

const inside = (root: string, p: string): string | undefined => {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : rel.split(path.sep).join('/');
};

/**
 * Which services can be traced, and how. With `sources` (the workspace's C, C++ and Python files) a
 * service is only traced when its container sees some of them; the others (databases, proxies…)
 * run as they are, unless `.codegraph.json` names them.
 */
export function planServices(
  project: ComposeProject,
  root: string,
  o: { only?: string[]; config?: ProjectConfig['compose']; sources?: SourceFile[] } = {},
): { plans: ServicePlan[]; skipped: { name: string; why: string }[] } {
  const plans: ServicePlan[] = [];
  const skipped: { name: string; why: string }[] = [];
  const cfg = o.config ?? {};
  for (const [name, s] of Object.entries(project.services)) {
    if (o.only?.length && !o.only.includes(name)) continue;
    // per-service settings are tables keyed by service names: a service may be called `constructor`
    const prebuild = lookup(cfg.build ?? {}, name);
    const configured = lookup(cfg.sourcePath ?? {}, name);
    const env = lookup(cfg.env ?? {}, name);
    const asked = !!(o.only?.includes(name) || cfg.services?.includes(name) || prebuild || configured || env);
    const mounts: ServicePlan['mounts'] = [];
    for (const v of s.volumes ?? []) {
      if (v.type !== 'bind' || !v.source) continue;
      const rel = inside(root, v.source);
      if (rel !== undefined) mounts.push({ rel, target: v.target, ...(v.bind && Object.keys(v.bind).length ? { bind: v.bind } : {}) });
    }
    if (configured && !mounts.some((m) => m.target === configured)) mounts.push({ rel: '', target: configured });
    const mounted = (rel: string) => mounts.some((m) => m.rel === '' || rel === m.rel || rel.startsWith(m.rel + '/'));

    let image: ServicePlan['image'];
    const ctxRel = s.build?.context ? inside(root, s.build.context) : undefined;
    if (s.build && ctxRel !== undefined) {
      const ctxAbs = path.join(root, ...ctxRel.split('/').filter(Boolean));
      let text: string | undefined = s.build.dockerfile_inline;
      let dockerfile: string | undefined;
      if (text === undefined) {
        dockerfile = path.resolve(ctxAbs, s.build.dockerfile ?? 'Dockerfile');
        try {
          text = fs.readFileSync(dockerfile, 'utf8');
        } catch {
          text = undefined;
        }
      }
      if (text !== undefined) {
        const info = analyzeDockerfile(text, ctxAbs);
        const copies = info.copies.map((c) => ({ ...c, src: [ctxRel, c.src].filter(Boolean).join('/') }));
        // rebuilt only when it copies sources in (not just a requirements.txt or a config file)
        if (info.contextCopies && (!o.sources || o.sources.some((f) => copiedBy(copies, f.rel)))) {
          const tag = `codegraph-trace/${`${project.name}-${name}`.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}:latest`;
          image = {
            contextRel: ctxRel,
            dockerfile: s.build.dockerfile_inline === undefined ? dockerfile : undefined,
            inline: s.build.dockerfile_inline,
            copies,
            builds: info.buildStages.length > 0,
            tag,
          };
        }
      }
    }
    if (!mounts.length && !image) {
      if (asked) skipped.push({ name, why: 'neither mounts the workspace nor copies it into its image — set compose.sourcePath for it in .codegraph.json' });
      continue;
    }
    const seen = o.sources?.filter((f) => mounted(f.rel) || (image && copiedBy(image.copies, f.rel)));
    if (seen && !seen.length) {
      if (asked) skipped.push({ name, why: 'its container has none of the workspace’s C, C++ or Python sources — set compose.sourcePath for it in .codegraph.json' });
      continue; // a database, a proxy…: runs as it is
    }
    const system = /^\/(usr|bin|sbin|lib|lib64|etc|var|proc|sys|dev)(\/|$)/;
    const roots = [
      ...mounts.map((m) => ({ rel: m.rel, target: m.target })),
      ...(image?.copies ?? [])
        .filter((c) => !c.file || !system.test(c.dest))
        .map((c) => ({ rel: c.file ? path.posix.dirname(c.src).replace(/^\.$/, '') : c.src, target: c.dest })),
    ];
    plans.push({
      name,
      mounts,
      image,
      prebuild,
      env,
      roots,
      native: seen ? seen.some((f) => f.lang !== 'python') : true,
      python: seen ? seen.some((f) => f.lang === 'python') : true,
      wrap: true,
      ...(s.stop_signal ? { stopSignal: s.stop_signal } : {}),
    });
  }
  return { plans, skipped };
}

/** The part of an image's `.Config` (`docker image inspect`) that gives its command. */
export interface ImageConfig {
  Entrypoint?: string[] | null;
  Cmd?: string[] | null;
}

/** What a container runs: [entrypoint…, command…] the way Docker combines compose and image settings. */
export function effectiveCommand(s: ComposeService, image?: ImageConfig): string[] | undefined {
  const entry = s.entrypoint ?? image?.Entrypoint ?? [];
  const cmd = s.command ?? (s.entrypoint ? [] : (image?.Cmd ?? []));
  const all = [...(entry ?? []), ...(cmd ?? [])];
  return all.length ? all : undefined;
}

/** The override file: traced copy, /codegraph, trace environment, wrapper and traced image builds. */
export function composeOverride(
  plans: ServicePlan[],
  o: { mirror: string; codegraph: string; maxEvents: number; values: boolean; io?: boolean; dockerfiles?: Map<string, string>; live?: boolean; control?: boolean },
): { services: Record<string, unknown> } {
  const out = table<unknown>();
  for (const p of plans) {
    const selinux = p.mounts.find((m) => m.bind?.selinux)?.bind?.selinux;
    const svc: Record<string, unknown> = {
      volumes: [
        ...p.mounts.map((m) => ({
          type: 'bind',
          source: m.rel ? path.join(o.mirror, ...m.rel.split('/')) : o.mirror,
          target: m.target,
          ...(m.bind ? { bind: m.bind } : {}),
        })),
        { type: 'bind', source: o.codegraph, target: MOUNT, ...(selinux ? { bind: { selinux: 'z' } } : {}) },
      ],
      environment: {
        ...p.env,
        CODE_GRAPH_TRACE: `${MOUNT}/trace/${p.name}/{host}-{pid}.jsonl`,
        CODE_GRAPH_MAX_EVENTS: String(o.maxEvents),
        CODE_GRAPH_VALUES: o.values ? '1' : '0',
        CODE_GRAPH_IO: o.io === false ? '0' : '1',
        ...(o.live ? { CODE_GRAPH_LIVE: '1' } : {}),
        ...(o.control ? { CODE_GRAPH_CONTROL: `${MOUNT}/control` } : {}),
        CODE_GRAPH_SERVICE: p.name,
        CODE_GRAPH_PY_ROOTS: [...new Set(p.roots.map((r) => r.target))].join(':'),
        ...(p.prebuild ? { CODE_GRAPH_PREBUILD: p.prebuild } : {}),
        ...(p.stopSignal ? { CODE_GRAPH_STOP_SIGNAL: p.stopSignal } : {}),
      },
    };
    if (p.wrap) {
      svc.entrypoint = [`${MOUNT}/bin/cg-run`];
      if (p.command) svc.command = p.command;
    }
    if (p.image) {
      const ctx = path.join(o.mirror, ...p.image.contextRel.split('/').filter(Boolean));
      const traced = o.dockerfiles?.get(p.name);
      svc.image = p.image.tag;
      svc.build = {
        context: ctx,
        ...(p.image.inline !== undefined ? { dockerfile_inline: traced ?? p.image.inline } : { dockerfile: traced ?? '.codegraph.Dockerfile' }),
        additional_contexts: { [BUILD_CONTEXT]: o.codegraph },
      };
    }
    out[p.name] = svc;
  }
  return { services: out };
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

export interface ComposeRunInput {
  root: string;
  graph: CodeGraph;
  files: { abs: string; rel: string; lang: 'c' | 'cpp' | 'python' }[];
  /** Compose files (absolute), in order. */
  composeFiles: string[];
  profiles?: string[];
  /** Services to trace (default: every service whose code CodeGraph can reach). */
  services?: string[];
  /** `.codegraph.json` compose section (pre-builds, source paths, environment). */
  config?: ProjectConfig['compose'];
  docker?: string;
  runtimeDir: string;
  /** Scratch folder for the traced copy, /codegraph and the override (wiped). */
  workDir: string;
  parsers: () => Promise<Parsers>;
  /** How long the programs may run, counted from the first traced program's start. */
  timeoutMs: number;
  /** How long image builds and in-container builds may take before the first traced program starts. */
  startTimeoutMs: number;
  maxEvents: number;
  values: boolean;
  /** Record the files and sockets the programs use (default on). */
  io?: boolean;
  signal?: AbortSignal;
  /** Ends the run now (stops the project) and keeps the traces (a Stop button); `signal` cancels. */
  finish?: AbortSignal;
  /** Follow the containers while they run (what runs right now, every 200 ms). */
  live?: (u: LiveUpdate) => void;
  /** Hooks that stop the traced programs (core/runtime/pauses.ts): every container's, the time limit waiting. */
  pauses?: PauseSession;
  /** Containers of this project are running: may CodeGraph recreate (and afterwards stop) them? */
  confirmRecreate?: (running: string[]) => Promise<boolean>;
  onStage?: (stage: 'build' | 'run' | 'trace', message?: string) => void;
  log?: (line: string) => void;
}

export interface ServiceRun {
  name: string;
  /** Container name and id (one service may have several containers). */
  container?: string;
  id?: string;
  exit: number | null;
  state: string;
  traces: number;
  /** The signal `docker stop` sent it (its configuration's StopSignal: the service's or the image's). */
  stopSignal?: string;
}

export interface ComposeRunResult {
  ok: boolean;
  trace?: RunTrace;
  buildDiagnostics: Diagnostic[];
  runtimeDiagnostics: Diagnostic[];
  notes: string[];
  output: string;
  command: string;
  services: ServiceRun[];
  /** Something about this project needs `.codegraph.json` (CodeGraph could not tell it by itself). */
  needsConfig?: boolean;
}

const OUTPUT_MAX = 96 * 1024;

export async function runComposeTrace(o: ComposeRunInput): Promise<ComposeRunResult> {
  const docker = o.docker || 'docker';
  const notes: string[] = [];
  let needsConfig = false;
  const result = (extra: Partial<ComposeRunResult>): ComposeRunResult => ({
    ok: false,
    buildDiagnostics: [],
    runtimeDiagnostics: [],
    notes,
    output: '',
    command: '',
    services: [],
    needsConfig,
    ...extra,
  });
  const log = (l: string) => o.log?.(l);
  if (!o.composeFiles.length) {
    notes.push('no compose file');
    return result({ needsConfig: true });
  }
  const cwd = path.dirname(o.composeFiles[0]);

  // 1. the project as Compose sees it, and an engine to run it
  o.onStage?.('build', 'docker compose config');
  let project: ComposeProject;
  try {
    project = await composeConfig(docker, o.composeFiles, o);
  } catch (e) {
    notes.push(String((e as Error).message ?? e));
    return result({});
  }
  const daemon = await run(docker, ['version', '--format', '{{.Server.Version}}'], { cwd, timeoutMs: 30_000, signal: o.signal });
  if (daemon.code !== 0) {
    notes.push(`cannot reach the Docker engine (is Docker running, and may this user use it without sudo?): ${(daemon.stderr || daemon.error || '').trim().split('\n').pop()}`);
    return result({});
  }

  // 2. which services, and how
  const { plans, skipped } = planServices(project, o.root, { only: o.services, config: o.config, sources: o.files });
  for (const s of skipped) notes.push(`${s.name}: ${s.why}`);
  if (skipped.length) needsConfig = true;
  if (!plans.length) {
    notes.push(
      `no service has this workspace's sources (${Object.keys(project.services).join(', ') || 'no services'}): CodeGraph traces services that mount it (volumes: - ./:/app) or copy it into their image (COPY . …) — or tell it where the code is with compose.sourcePath in .codegraph.json`,
    );
    return result({ needsConfig: true });
  }
  const pname = project.name;
  const base = ['compose', '-p', pname, ...fileArgs(o.composeFiles, o.profiles)];

  // a program that already runs cannot be traced in place (the probes are compiled in, the tracer starts with it):
  // the project is started again with tracing. Containers of another project holding its names or host ports
  // would make that fail halfway, so say so now
  const others = await runningContainers(docker, cwd, o.signal);
  const clashes = conflictsWith(project, others, await busyHostPorts(project, others));
  if (clashes.length) {
    for (const c of clashes) {
      notes.push(
        c.container
          ? `${c.service}: ${c.what} is taken by the running container ${c.container} (${c.project ? `Compose project ${c.project}` : 'not started by Compose'}) — stop it first (docker stop ${c.container}) or give this project another one; CodeGraph starts the project again with tracing, it cannot trace programs already running`
          : `${c.service}: ${c.what} is taken by a program on this machine that is not a container — stop it first or give this project another port`,
      );
    }
    return result({});
  }

  // 3. the traced copy and the CodeGraph folder
  let workDir = o.workDir;
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {
    // files a container created as root in an earlier run: leave them, use a fresh folder
    workDir = `${o.workDir}-${Date.now()}`;
    log(`codegraph: could not clear ${o.workDir} (files from a container?) — using ${workDir}`);
  }
  const mirror = path.join(workDir, 'src');
  const cgDir = path.join(workDir, 'codegraph');
  fs.mkdirSync(workDir, { recursive: true });
  o.onStage?.('build', 'copying the workspace');
  const copied = mirrorWorkspace(o.root, mirror, [o.workDir, workDir]);
  const native = o.files.filter((f): f is { abs: string; rel: string; lang: 'c' | 'cpp' } => f.lang !== 'python');
  o.onStage?.('build', 'instrumenting');
  const inst = instrumentSources({ files: native, outDir: mirror, graph: o.graph, parsers: await o.parsers() });
  log(`traced copy: ${copied.files} files (${(copied.bytes / 1048576).toFixed(1)} MB), probes in ${inst.fns.length} functions of ${inst.instrumented} files`);
  log(
    `tracing ${plans.map((p) => `${p.name} (${[p.mounts.length ? `mounted at ${p.mounts.map((m) => m.target).join(', ')}` : '', p.image ? `image rebuilt from the copy${p.image.builds ? ', compiles in its Dockerfile' : ''}` : '', p.prebuild ? 'pre-build' : ''].filter(Boolean).join(', ')})`).join(', ')}`,
  );
  writeCodegraphDir(cgDir, o.runtimeDir, inst.fns.length, plans.map((p) => p.name), MOUNT, ownIoFunctions(o.graph));

  // 4. images built from the workspace: rebuilt from the copy, shims in their Dockerfile
  const dockerfiles = new Map<string, string>();
  for (const p of plans) {
    if (!p.image) continue;
    const ctx = path.join(mirror, ...p.image.contextRel.split('/').filter(Boolean));
    const original = p.image.inline ?? fs.readFileSync(p.image.dockerfile!, 'utf8');
    const traced = traceDockerfile(original, BUILD_CONTEXT, ctx);
    if (p.image.inline !== undefined) dockerfiles.set(p.name, traced.text);
    else {
      fs.writeFileSync(path.join(ctx, '.codegraph.Dockerfile'), traced.text);
      dockerfiles.set(p.name, '.codegraph.Dockerfile');
    }
  }
  const override = path.join(workDir, 'compose.codegraph.yaml');
  const writeOverride = () =>
    fs.writeFileSync(override, JSON.stringify(composeOverride(plans, { mirror, codegraph: cgDir, maxEvents: o.maxEvents, values: o.values, io: o.io, dockerfiles, live: !!o.live, control: !!o.pauses }), null, 2));
  writeOverride();
  const files = [...base, '-f', override];
  const imaged = plans.filter((p) => p.image).map((p) => p.name);
  let buildOutput = '';
  if (imaged.length) {
    o.onStage?.('build', `building ${imaged.join(', ')}`);
    log(`$ docker compose build ${imaged.join(' ')}   (from the traced copy)`);
    const b = await streamed(docker, [...files, 'build', ...imaged], { cwd, signal: o.signal, timeoutMs: o.startTimeoutMs, onLine: log });
    buildOutput = b.output;
    if (b.code !== 0) {
      notes.push(
        /additional_contexts|additional contexts/i.test(b.output)
          ? 'building the traced image needs Docker Compose 2.17+ with BuildKit'
          : `docker compose build ${imaged.join(' ')} failed (exit ${b.code}) — see the CodeGraph Run output`,
      );
      return result({ output: b.output, buildDiagnostics: buildErrors(b.output, plans, mirror, project) });
    }
  }

  // 5. what each wrapped container runs (the image's entrypoint/cmd when the compose file does not say)
  for (const p of plans) {
    if (!p.wrap) continue;
    const svc = lookup(project.services, p.name) ?? {};
    let cfg: { Entrypoint?: string[] | null; Cmd?: string[] | null } | undefined;
    if (!(svc.entrypoint && svc.command)) {
      const image = p.image?.tag ?? svc.image ?? `${pname}-${p.name}`;
      cfg = await inspectImage(docker, image, cwd, o.signal);
      if (!cfg) {
        const args = svc.build ? [...base, 'build', p.name] : ['pull', image];
        log(`$ docker ${svc.build ? `compose build ${p.name}` : `pull ${image}`}`);
        const b = await streamed(docker, args, { cwd, signal: o.signal, timeoutMs: o.startTimeoutMs, onLine: log });
        if (b.code !== 0) {
          notes.push(`${svc.build ? `docker compose build ${p.name}` : `docker pull ${image}`} failed (exit ${b.code}) — see the CodeGraph Run output`);
          return result({ output: b.output });
        }
        cfg = await inspectImage(docker, image, cwd, o.signal);
      }
    }
    p.command = effectiveCommand(svc, cfg);
    if (!p.command) {
      notes.push(`${p.name}: no command to run (neither the compose file nor the image says) — its wrapper is left out`);
      p.wrap = false;
    }
  }
  writeOverride();

  // 6. containers of this project already up get recreated with tracing, and afterwards started again as they
  //    were: ask first
  const ps0 = await run(docker, [...base, 'ps', '--format', '{{.Service}}'], { cwd, timeoutMs: 30_000, signal: o.signal });
  const running = ps0.code === 0 ? [...new Set(ps0.stdout.split('\n').map((l) => l.trim()).filter(Boolean))] : [];
  if (running.length && o.confirmRecreate && !(await o.confirmRecreate(running))) {
    notes.push('cancelled: the project is running');
    return result({});
  }

  // 7. up; stop when every traced container has ended, or at the time limit counted from the first
  //    traced program (image pulls and in-container builds do not count)
  const command = `docker compose up · ${plans.map((p) => p.name).join(', ')}`;
  o.onStage?.('build', 'docker compose up');
  log(`$ docker compose -p ${pname} ${o.composeFiles.map((f) => `-f ${path.relative(o.root, f) || f}`).join(' ')} -f <codegraph override> up`);
  const started = new Date().toISOString();
  let firstTrace = 0;
  let stopping: Promise<unknown> | undefined;
  let stopAsked = 0;
  let timedOut = false;
  let stoppedByYou = false;
  // `up` itself goes once the project was asked to stop and still runs two minutes later
  const upAbort = new AbortController();
  const stop = (why: string) => {
    if (stopping) return;
    log(`codegraph: ${why} — stopping the project`);
    stopAsked = Date.now();
    stopping = run(docker, [...files, 'stop', '-t', '5'], { cwd, timeoutMs: 90_000 });
  };
  // hooks: the programs read the control file (each container sees it at /codegraph/control)
  if (o.pauses) {
    o.pauses.setFunctions(inst.fns);
    o.pauses.begin(path.join(cgDir, 'control'), (hello) => {
      const p = plans.find((x) => x.name === hello.svc);
      return p && typeof hello.root === 'string' ? containerPaths(hello.root, p.roots) : undefined;
    });
  }
  const tracesNow = () => plans.reduce((n, p) => n + safeList(path.join(cgDir, 'trace', p.name)).filter((f) => f.endsWith('.jsonl')).length, 0);
  const t0 = Date.now();
  let checking = false;
  let seenUp = false;
  // the time the programs ran: not while a hook holds them
  let ran = 0;
  let lastPoll = Date.now();
  const poll = setInterval(() => {
    const now = Date.now();
    if (firstTrace && !o.pauses?.isPaused()) ran += now - lastPoll;
    lastPoll = now;
    if (!firstTrace && tracesNow() > 0) {
      firstTrace = Date.now();
      o.onStage?.('run', command);
    }
    if (stopAsked && now - stopAsked > 120_000) upAbort.abort();
    if (firstTrace && o.timeoutMs > 0 && ran > o.timeoutMs) {
      timedOut = true;
      stop(`time limit (${Math.round(o.timeoutMs / 1000)} s)`);
    } else if (!firstTrace && Date.now() - t0 > o.startTimeoutMs) stop(`no traced program started within ${Math.round(o.startTimeoutMs / 1000)} s`);
    if (checking || stopping) return;
    checking = true;
    void serviceStates(docker, files, cwd).then((st) => {
      checking = false;
      const mine = st.filter((x) => plans.some((p) => p.name === x.name));
      if (mine.some((x) => x.state === 'running')) seenUp = true;
      if (seenUp && mine.length && mine.every((x) => x.state === 'exited' || x.state === 'dead')) stop('the traced services have ended');
    });
  }, 1000);
  const onAbort = () => stop('cancelled');
  const onFinish = () => {
    stoppedByYou = true;
    stop('stopped by you');
  };
  o.signal?.addEventListener('abort', onAbort);
  o.finish?.addEventListener('abort', onFinish);
  // the containers as they run: every traced process's latest "what runs now"
  const tail = o.live
    ? new LiveTail({
        graph: o.graph,
        sources: () =>
          plans.flatMap((p) =>
            safeList(path.join(cgDir, 'trace', p.name))
              .filter((f) => /\.jsonl(\.\d+)?$/.test(f))
              .map((f) => ({
                file: path.join(cgDir, 'trace', p.name, f),
                proc: p.name,
                fns: inst.fns,
                mapFile: (h: Record<string, unknown>) => (typeof h.root === 'string' ? containerPaths(h.root, p.roots) : undefined),
              })),
          ),
        onUpdate: o.live,
      })
    : undefined;
  tail?.begin();
  const up = await streamed(docker, [...files, 'up', '--no-color'], { cwd, onLine: log, signal: upAbort.signal });
  clearInterval(poll);
  tail?.end();
  o.pauses?.end();
  o.signal?.removeEventListener('abort', onAbort);
  o.finish?.removeEventListener('abort', onFinish);
  await stopping;
  if (timedOut) notes.push(`stopped after ${Math.round(o.timeoutMs / 1000)} s (codeGraph.run.timeoutSeconds)`);
  if (stoppedByYou) notes.push('stopped by you');
  const held = o.pauses && heldNote(o.pauses.state());
  if (held) notes.push(held);
  if (up.error) notes.push(`docker compose up: ${up.error}`);

  // 8. how each container ended, the logs of services that never ran a traced program; then down
  const services = await serviceStates(docker, files, cwd);
  const traceFiles = new Map(plans.map((p) => [p.name, safeList(path.join(cgDir, 'trace', p.name)).filter((f) => /\.jsonl(\.\d+)?$/.test(f))]));
  const logsOf = new Map<string, string>();
  for (const p of plans) {
    if (traceFiles.get(p.name)!.length) continue;
    const r = await run(docker, [...files, 'logs', '--no-color', '--no-log-prefix', p.name], { cwd, timeoutMs: 30_000 });
    logsOf.set(p.name, r.stdout + r.stderr);
  }
  if (running.length) {
    // it was up before: what the trace started, removed; what ran, started again from the compose files as they
    // are, so the traced containers are replaced by the originals and the rest keep their containers
    const extra = [...new Set(services.map((s) => s.name))].filter((n) => !running.includes(n));
    if (extra.length) await run(docker, [...files, 'rm', '-fs', ...extra], { cwd, timeoutMs: 120_000 });
    const back = await run(docker, [...base, 'up', '-d', '--no-build', ...running], { cwd, timeoutMs: 300_000 });
    if (back.code === 0) {
      log(`codegraph: started again as before the trace: ${running.join(', ')}`);
      notes.push(`${running.join(', ')}: started again as before the trace`);
    } else {
      const why = (back.stderr || back.error || '').trim().split('\n').pop();
      log(`codegraph: could not start ${running.join(', ')} again: ${why}`);
      notes.push(`${running.join(', ')} ran before the trace and could not be started again (docker compose up -d): ${why}`);
    }
  } else {
    await run(docker, [...files, 'down', '--timeout', '5'], { cwd, timeoutMs: 120_000 });
    log('codegraph: project taken down');
  }

  // 9. traces → one timeline; processes named after their container
  o.onStage?.('trace');
  const parts: { name: string; trace: RunTrace }[] = [];
  for (const p of plans) {
    const dir = path.join(cgDir, 'trace', p.name);
    const mine = services.filter((s) => s.name === p.name);
    const loaded: { trace: RunTrace; host: string }[] = [];
    for (const f of traceFiles.get(p.name)!) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      const header = headerOf(text);
      const mapFile = header?.lang === 'python' && typeof header.root === 'string' ? containerPaths(header.root, p.roots) : undefined;
      // files the program used: workspace paths where the container sees the workspace
      const mapPath = containerPaths('/', p.roots);
      const tr = parseTrace(text, o.graph, { fns: inst.fns, command: p.name, started, exit: { code: null, timedOut, stopped: stoppedByYou || undefined }, mapFile, mapPath });
      if (!tr.spans.t.length) continue; // e.g. a Python helper that never touched workspace code
      loaded.push({ trace: tr, host: /^(.*)-\d+\.jsonl/.exec(f)?.[1] ?? '' });
    }
    const byContainer = new Map<string, { trace: RunTrace; host: string }[]>();
    for (const l of loaded) (byContainer.get(l.host) ?? byContainer.set(l.host, []).get(l.host)!).push(l);
    for (const [host, list] of byContainer) {
      const c = mine.find((s) => (s.id && host && s.id.startsWith(host)) || s.container === host) ?? (mine.length === 1 ? mine[0] : undefined);
      const label = mine.length > 1 && c?.container ? c.container.replace(new RegExp(`^${escapeRe(pname)}[-_]`), '') : p.name;
      for (const l of list) {
        // the container's exit code is its main process's: PID 1, or its only traced program; one that stands for the
        // stop docker stop made (its stop signal, the SIGKILL after it) is that stop, not a failure (core/runtime/ending.ts)
        if (c && (l.trace.pid === 1 || list.length === 1)) {
          const exit = { ...l.trace.exit, code: c.exit, ...(c.stopSignal ? { stopSignal: signalName(c.stopSignal) ?? c.stopSignal } : {}) };
          l.trace.exit = { ...exit, code: (timedOut || stoppedByYou) && endedByStop(exit) ? null : c.exit };
        }
        parts.push({ name: list.length > 1 ? `${label}/${l.trace.exe ?? (l.trace.lang === 'python' ? 'python' : 'pid')}#${l.trace.pid ?? '?'}` : label, trace: l.trace });
      }
    }
  }
  for (const s of services) s.traces = parts.filter((x) => x.name === s.name || x.name.startsWith(s.name + '/')).length;
  const output = (buildOutput ? buildOutput + '\n' : '') + up.output;

  // services that never ran a traced program: their build errors in red, and what to do about it
  const buildDiagnostics: Diagnostic[] = [];
  for (const p of plans) {
    if (parts.some((x) => x.name === p.name || x.name.startsWith(p.name + '/') || x.name.startsWith(p.name + '-'))) continue;
    const st = services.find((x) => x.name === p.name);
    const own = logsOf.get(p.name) ?? '';
    const diags = errorsIn(own, p, mirror, project);
    buildDiagnostics.push(...diags);
    const errs = diags.filter((d) => d.severity === 'error').length;
    const compiled = fs.existsSync(path.join(cgDir, 'trace', p.name, '.compiled'));
    let why = '';
    if (errs) why = ` — ${errs} build error(s)`;
    else if (p.native && !compiled && !p.image?.builds) {
      why = ' — it compiled nothing in its container (does it run a program built elsewhere, or call the compiler by full path? set compose.build for it in .codegraph.json)';
      needsConfig = true;
    } else if (p.python && !p.native) {
      why = ` — no workspace Python code ran in it (looked under ${[...new Set(p.roots.map((r) => r.target))].join(', ')}; is its code somewhere else? set compose.sourcePath for it in .codegraph.json)`;
      needsConfig = true;
    }
    notes.push(`${p.name}: ${st ? (st.state === 'exited' ? `exited ${st.exit ?? '?'}` : st.state) : 'did not start'} without running a traced program${why}`);
  }
  if (!parts.length) {
    notes.push('no traced program ran (see the CodeGraph Run output for the containers’ logs)');
    return result({ output, command, services, buildDiagnostics });
  }
  const trace = mergeTraces(parts, o.graph, { command, output: output.length > OUTPUT_MAX ? '…' + output.slice(-OUTPUT_MAX) : output, started });
  if (trace.truncated) notes.push(`recorded the first ${o.maxEvents.toLocaleString('en')} events per process in detail; counts cover the whole run`);
  return { ok: true, trace, buildDiagnostics, runtimeDiagnostics: traceDiagnostics(trace, o.graph), notes, output, command, services, needsConfig };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function headerOf(text: string): Record<string, unknown> | undefined {
  try {
    const first = text.slice(0, text.indexOf('\n') >>> 0 || undefined);
    const h = JSON.parse(first) as Record<string, unknown>;
    return h && h.k === 'h' ? h : undefined;
  } catch {
    return undefined;
  }
}

/** Python traces record paths relative to their root (a container path, `/` for several): back to the workspace. */
export function containerPaths(root: string, roots: ServicePlan['roots']): (f: string) => string {
  const sorted = roots.map((r) => ({ rel: r.rel, target: r.target.replace(/(?<!\/)\/+$/, '') })).sort((a, b) => b.target.length - a.target.length);
  return (f: string) => {
    const abs = path.posix.join(root || '/', f);
    const r = sorted.find((x) => abs === x.target || abs.startsWith(x.target + '/'));
    if (!r) return f;
    return [r.rel, abs.slice(r.target.length).replace(/^\//, '')].filter(Boolean).join('/');
  };
}

/** Compiler errors in a container's output, with its paths mapped back to the workspace. */
function errorsIn(text: string, p: ServicePlan, mirror: string, project: ComposeProject): Diagnostic[] {
  if (!text) return [];
  const svc = lookup(project.services, p.name) ?? {};
  const toMirror = (t: string) => {
    let out = t;
    for (const m of [...p.roots].sort((a, b) => b.target.length - a.target.length))
      out = out.split(m.target.replace(/\/$/, '') + '/').join(path.join(mirror, ...m.rel.split('/').filter(Boolean)) + '/');
    return out;
  };
  const wd = svc.working_dir ? toMirror(svc.working_dir.replace(/\/$/, '') + '/').replace(/\/$/, '') : mirror;
  const parsed = parseCompilerOutput(toMirror(text), wd, mirror, 'compiler', (abs) => inside(mirror, abs));
  // the image's own build command: a library header's error is an error, on the line that includes it
  return [...parsed.diags, ...placeElsewhere(parsed.elsewhere, { exact: true })];
}

/** Build output of traced images (BuildKit prefixes lines with step numbers): errors mapped back. */
function buildErrors(text: string, plans: ServicePlan[], mirror: string, project: ComposeProject): Diagnostic[] {
  const lines = text.split('\n').map((l) => l.replace(/^#\d+\s+[\d.]+\s+/, ''));
  return plans.filter((p) => p.image).flatMap((p) => errorsIn(lines.join('\n'), p, mirror, project));
}

async function inspectImage(docker: string, image: string, cwd: string, signal?: AbortSignal): Promise<ImageConfig | undefined> {
  const r = await run(docker, ['image', 'inspect', image, '--format', '{{json .Config}}'], { cwd, timeoutMs: 30_000, signal });
  if (r.code !== 0) return undefined;
  try {
    return (JSON.parse(r.stdout) as ImageConfig | null) ?? undefined;
  } catch {
    return undefined;
  }
}

/** A running container, as `docker ps` lists it. */
export interface RunningContainer {
  name: string;
  /** Its Compose project, if Compose started it. */
  project?: string;
  /** Host ports it publishes, as `8080/tcp`. */
  ports: string[];
}

async function runningContainers(docker: string, cwd: string, signal?: AbortSignal): Promise<RunningContainer[]> {
  const r = await run(docker, ['ps', '--format', '{{json .}}'], { cwd, timeoutMs: 30_000, signal });
  if (r.code !== 0) return [];
  const out: RunningContainer[] = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as { Names?: string; Ports?: string; Labels?: string };
      const project = /(?:^|,)com\.docker\.compose\.project=([^,]*)/.exec(j.Labels ?? '')?.[1];
      const ports = publishedPorts(j.Ports ?? '');
      for (const name of (j.Names ?? '').split(',')) if (name) out.push({ name, project, ports });
    } catch {
      /* not a row */
    }
  }
  return out;
}

/**
 * The host ports a container publishes, from `docker ps`'s Ports column, as `8080/tcp`: single ports and ranges
 * (`0.0.0.0:8000-8002->8000-8002/tcp`), over IPv4 and IPv6.
 */
export function publishedPorts(column: string): string[] {
  const out = new Set<string>();
  for (const m of column.matchAll(/:(\d+)(?:-(\d+))?->[\d-]+\/(\w+)/g)) {
    const lo = Number(m[1]);
    const hi = Math.min(Number(m[2] ?? m[1]), lo + 65535);
    for (let port = lo; port <= hi; port++) out.add(`${port}/${m[3]}`);
  }
  return [...out];
}

/** A host port a service publishes: `8080/tcp`, and the address it is bound on, if the service names one. */
interface WantedPort {
  service: string;
  port: number;
  proto: string;
  ip?: string;
}

function wantedPorts(project: ComposeProject): WantedPort[] {
  const out: WantedPort[] = [];
  for (const [service, svc] of Object.entries(project.services)) {
    for (const p of svc.ports ?? []) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(String(p.published ?? ''));
      if (!m) continue; // a port Docker picks
      for (let port = Number(m[1]); port <= Number(m[2] ?? m[1]); port++) out.push({ service, port, proto: p.protocol ?? 'tcp', ip: p.host_ip || undefined });
    }
  }
  return out;
}

/** What holds a name or a port the project needs: a container (`container`, its `project`), or a program on this machine. */
export interface Clash {
  service: string;
  what: string;
  container?: string;
  project?: string;
}

/**
 * What holds a container name or a host port this project's services need, so that `docker compose up` would stop
 * halfway: containers of other projects or started by hand, and, in `hostBusy`, ports a program on this machine that is
 * not a container listens on (see `busyHostPorts`). Containers of the project itself are not in the way (Compose
 * recreates them).
 */
export function conflictsWith(project: ComposeProject, containers: RunningContainer[], hostBusy: ReadonlySet<string> = new Set()): Clash[] {
  const out: Clash[] = [];
  const foreign = containers.filter((c) => c.project !== project.name);
  for (const [name, svc] of Object.entries(project.services)) {
    const cname = svc.container_name;
    const byName = cname ? foreign.find((c) => c.name === cname) : undefined;
    if (byName) out.push({ service: name, what: `the container name ${cname}`, container: byName.name, project: byName.project });
  }
  for (const w of wantedPorts(project)) {
    const key = `${w.port}/${w.proto}`;
    const holder = foreign.find((c) => c.ports.includes(key));
    if (holder) out.push({ service: w.service, what: `host port ${key}`, container: holder.name, project: holder.project });
    else if (hostBusy.has(key)) out.push({ service: w.service, what: `host port ${key}` });
  }
  return out;
}

/**
 * The host ports the project publishes that a program on this machine, not a container, already holds: each one no
 * container lists is bound for a moment, on every address the port would take (`addressesFor`). Only where Docker runs
 * on this machine (no `DOCKER_HOST` naming another one); a port the user may not bind (below 1024 without the right)
 * is left to Compose.
 */
export async function busyHostPorts(project: ComposeProject, containers: RunningContainer[], env: NodeJS.ProcessEnv = process.env): Promise<Set<string>> {
  const busy = new Set<string>();
  const host = env.DOCKER_HOST ?? '';
  if (host && !/^(unix|npipe):/.test(host)) return busy;
  const byContainers = new Set(containers.flatMap((c) => c.ports));
  for (const w of wantedPorts(project)) {
    const key = `${w.port}/${w.proto}`;
    if (byContainers.has(key) || busy.has(key)) continue;
    for (const ip of addressesFor(w.ip)) {
      if ((await portState(w.port, w.proto, ip)) !== 'busy') continue;
      busy.add(key);
      break;
    }
  }
  return busy;
}

/**
 * Where a port published on `ip` listens: that address, or, published on every address (none given, 0.0.0.0, ::),
 * all of them and each of this machine's own. A program holding the port on one address only (127.0.0.1) leaves the
 * others free to bind on macOS and Windows, where a socket may share a port with one on a narrower address, so each
 * is tried; link-local IPv6 addresses, which need their interface, are left out.
 */
function addressesFor(ip?: string): (string | undefined)[] {
  if (ip && ip !== '0.0.0.0' && ip !== '::') return [ip];
  const own = Object.values(os.networkInterfaces())
    .flat()
    .flatMap((a) => (a && !(a.family === 'IPv6' && a.scopeid) ? [a.address] : []));
  return [ip, ...new Set(own)];
}

/** Whether a port can be bound now: `busy` when something holds it, `unknown` when binding is not allowed or fails otherwise. */
function portState(port: number, proto: string, ip?: string): Promise<'free' | 'busy' | 'unknown'> {
  const verdict = (e?: NodeJS.ErrnoException): 'free' | 'busy' | 'unknown' => (!e ? 'free' : e.code === 'EADDRINUSE' ? 'busy' : 'unknown');
  return new Promise((resolve) => {
    if (proto === 'udp') {
      const sock = dgram.createSocket(ip?.includes(':') ? 'udp6' : 'udp4');
      sock.once('error', (e) => {
        sock.close();
        resolve(verdict(e));
      });
      sock.bind({ port, address: ip, exclusive: true }, () => sock.close(() => resolve('free')));
      return;
    }
    const srv = net.createServer();
    srv.once('error', (e) => resolve(verdict(e)));
    srv.listen({ port, host: ip, exclusive: true }, () => srv.close(() => resolve('free')));
  });
}

/** Exit code and state of every container of the project (`docker compose ps -a`). */
async function serviceStates(docker: string, files: string[], cwd: string): Promise<ServiceRun[]> {
  const r = await run(docker, [...files, 'ps', '-a', '--format', 'json'], { cwd, timeoutMs: 30_000 });
  if (r.code !== 0) return [];
  const rows: { Service?: string; Name?: string; ID?: string; ExitCode?: number; State?: string }[] = [];
  const text = r.stdout.trim();
  try {
    if (text.startsWith('[')) rows.push(...(JSON.parse(text) as typeof rows));
    else for (const l of text.split('\n')) if (l.trim()) rows.push(JSON.parse(l) as (typeof rows)[number]);
  } catch {
    return [];
  }
  const out: ServiceRun[] = rows
    .filter((x) => x.Service)
    .map((x) => ({ name: x.Service!, container: x.Name, id: x.ID, exit: typeof x.ExitCode === 'number' ? x.ExitCode : null, state: x.State ?? '', traces: 0 }));
  // the stop signal each container was configured with (compose stop_signal or the image's STOPSIGNAL)
  const ids = out.flatMap((s) => s.id ?? []);
  if (ids.length) {
    const i = await run(docker, ['inspect', '--format', '{{.Id}} {{.Config.StopSignal}}', ...ids], { cwd, timeoutMs: 30_000 });
    for (const l of i.code === 0 ? i.stdout.split('\n') : []) {
      const [id, sig] = l.trim().split(/\s+/);
      const s = id && sig ? out.find((x) => x.id && id.startsWith(x.id)) : undefined;
      if (s) s.stopSignal = sig;
    }
  }
  return out;
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Runs a command, passing every output line on as it comes; keeps the tail of the output. */
function streamed(
  cmd: string,
  args: string[],
  o: { cwd: string; onLine?: (l: string) => void; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ code: number | null; output: string; error?: string }> {
  return new Promise((resolve) => {
    let output = '';
    let pending = '';
    let child;
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ code: null, output, error: String(e) });
      return;
    }
    const take = (d: Buffer) => {
      const s = d.toString();
      output += s;
      if (output.length > OUTPUT_MAX * 2) output = output.slice(-OUTPUT_MAX);
      pending += s;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const l of lines) o.onLine?.(l.replace(/\r$/, ''));
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const kill = () => child.kill('SIGTERM');
    const timer = o.timeoutMs ? setTimeout(kill, o.timeoutMs) : undefined;
    o.signal?.addEventListener('abort', kill);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, output, error: String(e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', kill);
      if (pending) o.onLine?.(pending);
      resolve({ code, output });
    });
  });
}
