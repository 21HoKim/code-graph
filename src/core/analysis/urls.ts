/**
 * Addresses as libraries write them, read the same way for every language: URLs and their schemes, bare
 * `host:port` targets, database connection strings (`host=db port=5432`, `host=db;port=3306`), the database a library
 * is told to use by name (`soci::postgresql`, `"MySQL"`, `"QPSQL"`), and file databases (`sqlite:///state.db`).
 *
 * Pure functions: used by core/analysis/outside.ts once the workspace is linked and an address's value is known.
 * A scheme or a database is added as a row of `SCHEMES` or `BACKENDS`.
 */
import type { NetProto } from './model';
import { lookup, table } from '../../shared/table';

/** URL schemes and the protocol each names, with its default port. `file`: a database kept in a file (SQLite). */
const SCHEMES: Record<string, { proto?: NetProto; port: string; file?: boolean }> = table({
  http: { proto: 'http', port: '80' },
  https: { proto: 'https', port: '443' },
  ws: { proto: 'ws', port: '80' },
  wss: { proto: 'wss', port: '443' },
  grpc: { proto: 'grpc', port: '' },
  amqp: { proto: 'amqp', port: '5672' },
  amqps: { proto: 'amqp', port: '5671' },
  mqtt: { proto: 'mqtt', port: '1883' },
  mqtts: { proto: 'mqtt', port: '8883' },
  mysql: { proto: 'mysql', port: '3306' },
  mariadb: { proto: 'mysql', port: '3306' },
  mysqlx: { proto: 'mysql', port: '33060' },
  postgres: { proto: 'postgres', port: '5432' },
  postgresql: { proto: 'postgres', port: '5432' },
  redis: { proto: 'redis', port: '6379' },
  rediss: { proto: 'redis', port: '6379' },
  mongodb: { proto: 'mongodb', port: '27017' },
  'mongodb+srv': { proto: 'mongodb', port: '' },
  smtp: { proto: 'smtp', port: '25' },
  smtps: { proto: 'smtp', port: '465' },
  ftp: { proto: 'ftp', port: '21' },
  ssh: { proto: 'ssh', port: '22' },
  sftp: { proto: 'ssh', port: '22' },
  sqlite: { port: '', file: true },
  sqlite3: { port: '', file: true },
});

/**
 * Databases as libraries name them, to the scheme of their URLs: soci's backends (`soci::mysql`), POCO's connectors
 * (`"PostgreSQL"`), Qt's drivers (`"QMYSQL"`, the `Q` dropped), the names written in configuration (`"postgres"`).
 */
const BACKENDS: Record<string, string> = table({
  mysql: 'mysql',
  mariadb: 'mysql',
  postgresql: 'postgresql',
  postgres: 'postgresql',
  psql: 'postgresql',
  pgsql: 'postgresql',
  sqlite: 'sqlite',
  sqlite3: 'sqlite',
});

interface Scheme {
  name: string;
  proto?: NetProto;
  port: string;
  file?: boolean;
}

/**
 * The scheme a URL starts with, when it names one this knows: as written (`mongodb+srv`), or the database before a
 * driver (`postgresql+asyncpg://`, as SQLAlchemy writes it).
 */
export function scheme(u: string): Scheme | undefined {
  const m = /^([\w+.-]+):\/\//.exec(u.trim());
  if (!m) return undefined;
  const name = m[1].toLowerCase();
  const row = lookup(SCHEMES, name);
  if (row) return { name, ...row };
  const base = name.split('+')[0];
  const b = lookup(SCHEMES, base);
  return b ? { name: base, ...b } : undefined;
}

export function schemeProto(u: string): NetProto | undefined {
  return scheme(u)?.proto;
}

/** The scheme for a database a library is told to use by name: `soci::postgresql`, `"MySQL"`, `"QSQLITE"`. */
export function backendScheme(text: string): string | undefined {
  const name = text
    .trim()
    .replace(/^(?:[rLuU]|u8)?["'](.*)["']$/s, '$1')
    .replace(/^.*::/, '')
    .toLowerCase();
  return lookup(BACKENDS, name) ?? (name.startsWith('q') ? lookup(BACKENDS, name.slice(1)) : undefined);
}

/** A scheme of databases kept in a file (SQLite). */
export function isFileScheme(name: string | undefined): boolean {
  return !!name && !!lookup(SCHEMES, name)?.file;
}

/** A connection string given without a scheme, with the scheme of the database it was given for. */
export function withScheme(value: string, schemeName: string | undefined): string {
  return schemeName && !/^[\w+.-]+:\/\//.test(value.trim()) ? `${schemeName}://${value.trim()}` : value;
}

/** `key=value` pairs separated by spaces or `;`: a connection string (`host=db port=5432`, `host=db;port=3306`). */
function pairs(s: string): Map<string, string> | undefined {
  if (!/^\s*[A-Za-z_][\w ]*(?:[^\S ]\s*)?=/.test(s)) return undefined;
  const out = new Map<string, string>();
  for (const m of s.matchAll(/\b([A-Za-z_]\w*)\s*=\s*('[^']*'|[^\s;]*)/g)) out.set(m[1].toLowerCase(), m[2].replace(/^'|'$/g, ''));
  return out.size ? out : undefined;
}

/**
 * Where an address string points: a URL (`https://api.example.com:8443/x`, `redis://cache:6379/0`, `tcp://*:5555`;
 * the scheme's default port when none is written, credentials skipped), a bare `host:port` (`grpc.example:50051`,
 * `[::1]:7000`), or a database connection string (`host=db port=5432 dbname=app`), with or without a scheme before it
 * (`postgresql://dbname=app host=db`).
 */
export function parseUrl(u: string): { proto?: NetProto; host: string; port: string } | undefined {
  const sc = scheme(u);
  const rest = sc ? u.trim().replace(/^[\w+.-]+:\/\//, '') : u;
  const kv = pairs(rest);
  if (kv) {
    const host = kv.get('host') ?? kv.get('hostaddr') ?? kv.get('server');
    return host ? { proto: sc?.proto, host, port: kv.get('port') ?? sc?.port ?? '' } : undefined;
  }
  const m = /^[\w+.-]+:\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^/:?#,]+)(?::(\d+|\{[^}]*\}))?/.exec(u);
  if (m) return { proto: sc?.proto, host: m[1], port: m[2] ?? sc?.port ?? '' };
  const bare = /^(\[[^\]]+\]|[A-Za-z0-9_.*-]+):(\d+|\{[^}]*\})$/.exec(u.trim());
  if (bare) return { host: bare[1], port: bare[2] };
  return undefined;
}

/**
 * The file a database URL keeps its data in, for a database kept in a file: `sqlite:///state.db` → `state.db`,
 * `sqlite:////var/db/x.db` → `/var/db/x.db`, `sqlite3://db=state.db timeout=2` → `state.db`. `null`: a database in
 * memory (`sqlite://`, `:memory:`), no file. `undefined`: not a file database.
 */
export function dbFilePath(u: string): string | null | undefined {
  const sc = scheme(u);
  if (!sc?.file) return undefined;
  const rest = u.trim().replace(/^[\w+.-]+:\/\//, '');
  const kv = pairs(rest);
  const path = kv ? (kv.get('db') ?? kv.get('dbname') ?? kv.get('database') ?? '') : rest.replace(/^\//, '').replace(/[?#].*/s, '');
  return !path || path === ':memory:' ? null : path;
}
