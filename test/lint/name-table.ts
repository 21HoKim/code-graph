// Cases of codegraph/name-table (test/lint-rules.test.ts). A line the rule must report ends in the marker below;
// every other line is one it must leave alone.
import { lookup, table } from '../../src/shared/table';

interface Customer {
  name: string;
  email: string;
}

export function typed(customers: Customer[], name: string): unknown[] {
  const byName: Record<string, Customer> = {};
  for (const c of customers) byName[c.name] = c; // reported
  const found = byName[name]; // reported
  delete byName[name]; // reported
  const has = name in byName; // reported
  const written = byName['Customer'];
  const dotted = byName.Customer;
  return [found, has, written, dotted];
}

export function indexSignature(name: string): unknown {
  const counts: { [key: string]: number } = {};
  counts[name] = 1; // reported
  return counts;
}

export function closedKeys(level: 'low' | 'high'): number {
  const order: Record<'low' | 'high', number> = { low: 0, high: 1 };
  return order[level];
}

const LEVELS = { low: 0, high: 1 };

export const levelOf = (level: keyof typeof LEVELS): number => LEVELS[level];

export const isLevel = (word: string): boolean => word in LEVELS; // reported

export function withTable(customers: Customer[], name: string): Customer | undefined {
  const byName = table<Customer>();
  for (const c of customers) byName[c.name] = c;
  return lookup(byName, name);
}

export function withMap(customers: Customer[], name: string): Customer | undefined {
  const byName = new Map(customers.map((c) => [c.name, c] as const));
  return byName.get(name);
}

export class Directory {
  private byName: Record<string, Customer> = {};

  add(c: Customer): void {
    this.byName[c.name] = c; // reported
  }

  get(name: string): Customer | undefined {
    return this.byName[name]; // reported
  }
}

export class SafeDirectory {
  private byName = table<Customer>();

  add(c: Customer): void {
    this.byName[c.name] = c;
  }
}
