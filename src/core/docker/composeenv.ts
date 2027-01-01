/**
 * The environment Docker Compose gives each service, read from the workspace's compose files without Docker: a
 * service's `environment:` (a mapping or a `KEY=value` list) and its `env_file:` files, with `${VAR:-default}`
 * filled in from the project's `.env`. The analysis uses it to show what an address read from the environment
 * (`getenv("PEER_HOST")`, `os.environ.get("PEER_HOST", "127.0.0.1")`) is when the program runs under Compose.
 *
 * Compose files are YAML; this reads the part of YAML they use: block mappings and lists, single-line flow
 * collections (`{ A: b }`, `["sh", "-c"]`), quoted and plain scalars, anchors and aliases with merge keys
 * (`<<: *node`), comments; block scalars (`|`, `>`) are skipped. Anything else is left out rather than guessed.
 * Node-only; no vscode import.
 */
import * as fs from 'fs';
import * as path from 'path';
import { table } from '../../shared/table';

export const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
export const OVERRIDE_FILES = ['compose.override.yaml', 'compose.override.yml', 'docker-compose.override.yaml', 'docker-compose.override.yml'];

/**
 * The compose files to use: configured ones, else what `docker compose` itself would read
 * (compose.yaml or docker-compose.yml, plus its override file).
 */
export function findComposeFiles(root: string, configured?: string[]): string[] {
  if (configured?.length) return configured.map((f) => path.resolve(root, f)).filter((f) => fs.existsSync(f));
  const main = COMPOSE_FILES.map((f) => path.join(root, f)).find((f) => fs.existsSync(f));
  if (!main) return [];
  const over = OVERRIDE_FILES.map((f) => path.join(root, f)).find((f) => fs.existsSync(f));
  return over ? [main, over] : [main];
}

/** One value a service gives a variable, and where it is written (workspace-relative file, 1-based line). */
export interface ComposeEnvValue {
  value: string;
  service: string;
  file: string;
  line: number;
}

/** Variable name → the values the services give it. */
export type ComposeEnv = Map<string, ComposeEnvValue[]>;

/**
 * The compose files `docker compose` would read in `root` (or the configured ones), and the environment their services
 * set. Undefined when there is no compose file or no service sets anything.
 */
export function readComposeEnv(root: string, configured?: string[]): ComposeEnv | undefined {
  const files = findComposeFiles(root, configured);
  if (!files.length) return undefined;
  const dotenv = readEnvFile(path.join(path.dirname(files[0]), '.env'));
  const vars = new Map((dotenv ?? []).map((e) => [e.key, e.value]));
  const out: ComposeEnv = new Map();
  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const rel = path.relative(root, file).split(path.sep).join('/');
    for (const v of serviceEnv(text, rel, path.dirname(file), root, vars)) {
      const list = out.get(v.key) ?? out.set(v.key, []).get(v.key)!;
      // an override file replaces the value its service had
      const i = list.findIndex((x) => x.service === v.service);
      if (i >= 0) list.splice(i, 1);
      list.push({ value: v.value, service: v.service, file: v.file, line: v.line });
    }
  }
  return out.size ? out : undefined;
}

/** The variables of every service of one compose file. */
export function serviceEnv(text: string, file: string, dir: string, root: string, vars: ReadonlyMap<string, string>): (ComposeEnvValue & { key: string })[] {
  const doc = parseYaml(text);
  const services = doc.value && typeof doc.value === 'object' && !Array.isArray(doc.value) ? (doc.value as YMap).services : undefined;
  if (!services || typeof services !== 'object' || Array.isArray(services)) return [];
  const out: (ComposeEnvValue & { key: string })[] = [];
  for (const [service, def] of Object.entries(services as YMap)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) continue;
    const d = def as YMap;
    const seen = new Map<string, ComposeEnvValue & { key: string }>();
    // env_file first: `environment:` wins over it
    const envFiles = typeof d.env_file === 'string' ? [d.env_file] : Array.isArray(d.env_file) ? d.env_file : [];
    for (const ef of envFiles) {
      const p = typeof ef === 'string' ? ef : ef && typeof ef === 'object' && typeof (ef as YMap).path === 'string' ? ((ef as YMap).path as string) : undefined;
      if (!p) continue;
      const abs = path.resolve(dir, p);
      for (const e of readEnvFile(abs) ?? []) seen.set(e.key, { key: e.key, value: e.value, service, file: path.relative(root, abs).split(path.sep).join('/'), line: e.line });
    }
    const env = d.environment;
    if (Array.isArray(env)) {
      const lines = doc.lines.get(env) as number[] | undefined;
      env.forEach((item, i) => {
        if (typeof item !== 'string') return;
        const eq = item.indexOf('=');
        if (eq <= 0) return; // `- KEY` alone: taken from the shell running Compose
        const key = item.slice(0, eq).trim();
        seen.set(key, { key, value: interpolate(item.slice(eq + 1), vars), service, file, line: lines?.[i] ?? 0 });
      });
    } else if (env && typeof env === 'object') {
      const lines = doc.lines.get(env) as Map<string, number> | undefined;
      for (const [key, v] of Object.entries(env as YMap)) {
        if (v === null || typeof v === 'object') continue;
        seen.set(key, { key, value: interpolate(String(v), vars), service, file, line: lines?.get(key) ?? 0 });
      }
    }
    out.push(...seen.values());
  }
  return out;
}

/** `${VAR}`, `${VAR:-default}`, `${VAR-default}`, `$VAR` from the project's `.env`; `$$` is a dollar sign. */
function interpolate(s: string, vars: ReadonlyMap<string, string>): string {
  return s.replace(/\$(\$|\{([A-Za-z_]\w*)(?:(:?[-?+])([^}]*))?\}|([A-Za-z_]\w*))/g, (_match, dollar: string, name?: string, op?: string, word?: string, bare?: string) => {
    if (dollar === '$') return '$';
    const v = vars.get(name ?? bare ?? '');
    if (bare) return v ?? '';
    const empty = v === undefined || (op?.startsWith(':') && v === '');
    if (op === ':-' || op === '-') return empty ? (word ?? '') : v!;
    if (op === ':+' || op === '+') return empty ? '' : (word ?? '');
    return v ?? '';
  });
}

/** `KEY=value` lines of an env file (`#` comments, `export`, quotes). Undefined when it cannot be read. */
function readEnvFile(file: string): { key: string; value: string; line: number }[] | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const out: { key: string; value: string; line: number }[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=/.exec(raw);
    if (!m) return;
    let v = raw.slice(m[0].length).trim();
    const q = /^(["'])(.*)\1$/.exec(v);
    if (q) v = q[2];
    else v = v.replace(/(?<!\s)\s+#.*/s, '');
    out.push({ key: m[1], value: v, line: i + 1 });
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// A small YAML reader: the subset compose files use

type YValue = string | number | boolean | null | YValue[] | YMap;
interface YMap {
  [key: string]: YValue;
}

/** A mapping's key as text: a scalar as written; a list or a map as a key (YAML has them, Compose not) is none. */
const keyText = (k: YValue): string | undefined => (k !== null && typeof k === 'object' ? undefined : String(k));

interface Line {
  indent: number;
  text: string;
  /** 1-based */
  no: number;
}

/** A document's value, and the line of each mapping key and list item (by the mapping or list object). */
export function parseYaml(text: string): { value: YValue; lines: WeakMap<object, Map<string, number> | number[]> } {
  const lines: Line[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const t = stripComment(raw);
    if (!t.trim() || /^(?:---|\.\.\.)\s*$/.test(t.trim())) return;
    lines.push({ indent: t.length - t.trimStart().length, text: t.trim(), no: i + 1 });
  });
  const anchors = new Map<string, YValue>();
  const where = new WeakMap<object, Map<string, number> | number[]>();
  let pos = 0;
  /** the line being read: where a flow collection's items are */
  let cur = 0;

  const scalar = (s: string): YValue => {
    s = s.trim();
    const alias = /^\*([\w.-]+)$/.exec(s);
    if (alias) return anchors.get(alias[1]) ?? null;
    if (s.startsWith('{') || s.startsWith('[')) return flow(s);
    const dq = /^"((?:[^"\\]|\\.)*)"$/.exec(s);
    if (dq) return dq[1].replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
    const sq = /^'((?:[^']|'')*)'$/.exec(s);
    if (sq) return sq[1].replace(/''/g, "'");
    if (/^(?:null|~)?$/.test(s)) return null;
    if (/^(?:true|false)$/i.test(s)) return /^true$/i.test(s);
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return s; // kept as written: ports, versions
    return s;
  };

  /** `{ a: b, c: [d] }`, `["sh", "-c"]` on one line. */
  const flow = (s: string): YValue => {
    let i = 0;
    const ws = () => {
      while (i < s.length && /\s/.test(s[i])) i++;
    };
    const item = (stop: string): YValue => {
      ws();
      if (s[i] === '{' || s[i] === '[') return coll();
      let j = i;
      if (s[i] === '"' || s[i] === "'") {
        const q = s[i];
        j++;
        // `\"` inside double quotes, `''` inside single ones
        while (j < s.length) {
          if (q === '"' && s[j] === '\\') j += 2;
          else if (q === "'" && s[j] === q && s[j + 1] === q) j += 2;
          else if (s[j] === q) break;
          else j++;
        }
        j++;
      } else while (j < s.length && !stop.includes(s[j])) j++;
      const out = scalar(s.slice(i, j));
      i = j;
      return out;
    };
    const coll = (): YValue => {
      const open = s[i++];
      if (open === '[') {
        const arr: YValue[] = [];
        where.set(arr, []);
        for (;;) {
          ws();
          if (i >= s.length || s[i] === ']') break;
          arr.push(item(',]'));
          (where.get(arr) as number[]).push(cur);
          ws();
          if (s[i] === ',') i++;
        }
        i++;
        return arr;
      }
      const map: YMap = table();
      const at = new Map<string, number>();
      where.set(map, at);
      for (;;) {
        ws();
        if (i >= s.length || s[i] === '}') break;
        const k = item(':,}');
        ws();
        let v: YValue = null;
        if (s[i] === ':') {
          i++;
          v = item(',}');
        }
        const key = keyText(k);
        if (key !== undefined) {
          map[key] = v;
          at.set(key, cur);
        }
        ws();
        if (s[i] === ',') i++;
      }
      i++;
      return map;
    };
    try {
      return coll();
    } catch {
      return null;
    }
  };

  /** A value whose first line is at `pos`, more indented than `parent`. */
  const block = (parent: number): YValue => {
    const first = lines[pos];
    if (!first || first.indent <= parent) return null;
    return first.text.startsWith('- ') || first.text === '-' ? list(first.indent) : map(first.indent);
  };

  const list = (indent: number): YValue[] => {
    const out: YValue[] = [];
    const at: number[] = [];
    where.set(out, at);
    while (pos < lines.length && lines[pos].indent === indent && (lines[pos].text.startsWith('- ') || lines[pos].text === '-')) {
      const l = lines[pos];
      cur = l.no;
      const rest = l.text.slice(1).trimStart();
      at.push(l.no);
      if (!rest) {
        pos++;
        out.push(block(indent));
      } else if (/^[^"'{[][^:]*:(?:\s|$)/.test(rest) || /^["'][^"']*["']\s*:(?:\s|$)/.test(rest)) {
        // `- key: value` starts a mapping, its other keys indented under the key
        lines[pos] = { indent: indent + (l.text.length - rest.length), text: rest, no: l.no };
        out.push(map(lines[pos].indent));
      } else {
        pos++;
        out.push(scalar(rest));
      }
    }
    return out;
  };

  const map = (indent: number): YMap => {
    const out: YMap = table();
    const at = new Map<string, number>();
    where.set(out, at);
    while (pos < lines.length && lines[pos].indent === indent && !lines[pos].text.startsWith('- ')) {
      const l = lines[pos];
      cur = l.no;
      const m = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^:\s](?:[^:]*[^:\s])?)\s*:(?:\s+(\S.*|))?$/.exec(l.text);
      pos++;
      if (!m) continue;
      const key = keyText(scalar(m[1]));
      let rest = (m[2] ?? '').trim();
      let anchor: string | undefined;
      const a = /^&([\w.-]+)/.exec(rest);
      if (a) {
        anchor = a[1];
        rest = rest.slice(a[0].length).trimStart();
      }
      let v: YValue;
      if (/^[|>][+-]?\d*$/.test(rest)) {
        while (pos < lines.length && lines[pos].indent > indent) pos++;
        v = null;
      } else if (rest) v = scalar(rest);
      // a list may sit at the key's own indent (`key:\n- a`)
      else if (lines[pos] && lines[pos].indent === indent && lines[pos].text.startsWith('- ')) v = list(indent);
      else v = block(indent);
      if (anchor) anchors.set(anchor, v);
      if (key === '<<') {
        for (const src of Array.isArray(v) ? v : [v]) {
          if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
          const srcLines = where.get(src) as Map<string, number> | undefined;
          for (const [k, x] of Object.entries(src)) {
            if (Object.hasOwn(out, k)) continue;
            out[k] = x;
            if (srcLines?.has(k)) at.set(k, srcLines.get(k)!);
          }
        }
        continue;
      }
      if (key === undefined) continue;
      out[key] = v;
      at.set(key, l.no);
    }
    return out;
  };

  const value = block(-1);
  return { value, lines: where };
}

/** A line without its comment: `#` at the start or after a space, outside quotes. */
function stripComment(s: string): string {
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = '';
      else if (c === '\\' && q === '"') i++;
    } else if (c === '"' || c === "'") {
      // a quote starts a quoted scalar only where one can start
      if (i === 0 || /[\s:[{,-]/.test(s[i - 1])) q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd();
  }
  return s.trimEnd();
}
