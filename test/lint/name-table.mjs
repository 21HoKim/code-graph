// Cases of codegraph/name-table in JavaScript (test/lint-rules.test.ts). A line the rule must report ends in the
// marker below; every other line is one it must leave alone.

export function counted(names) {
  const seen = {};
  for (const n of names) seen[n] = (seen[n] ?? 0) + 1; // reported
  return seen;
}

export function constantTable(word) {
  const OPS = { and: '&&', or: '||' };
  return OPS[word];
}

export function tested(word) {
  const OPS = { and: '&&' };
  return word in OPS; // reported
}

export function forgotten(name) {
  const cache = {};
  delete cache[name]; // reported
  return cache;
}

export function withoutPrototype(names) {
  const seen = Object.create(null);
  for (const n of names) seen[n] = true;
  return seen;
}
