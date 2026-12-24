/**
 * Tables keyed by names that come from the code or the files being read: functions, members, imports, Compose
 * services and variables. A plain object would answer names like `constructor`, `toString` or `__proto__` with its
 * built-in properties, so every such table is made with `table()` and read with `lookup()`.
 *
 * Both are used on the extension host, in the parse workers and in the webview. A table sent between them arrives as a
 * plain object again (structured clone, JSON), which is why reads go through `lookup()` even of tables made here.
 */

/** A table with no built-in properties, holding `rows`. */
export function table<T>(rows?: Readonly<Record<string, T>>): Record<string, T> {
  const t = Object.create(null) as Record<string, T>;
  if (rows) for (const k of Object.keys(rows)) t[k] = rows[k];
  return t;
}

/** The table's own row of that name: never one of an object's built-in properties. */
export function lookup<T>(t: Readonly<Record<string, T>>, name: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(t, name) ? t[name] : undefined;
}

/** Adds to the list a map holds under a key. */
export function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}
