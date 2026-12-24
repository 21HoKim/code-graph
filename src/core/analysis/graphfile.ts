/**
 * A graph as it is written to a file: *Export Graph as JSON* and `code-graph <dir> -o`. Other programs read these files
 * (format 1, docs/VERSIONING.md), so what is in them stays when the graph itself (model.ts) is held in another way.
 */
import type { CodeGraph } from './model';

export function graphJson(g: CodeGraph, indent = 0): string {
  // each relation with the number of its place in the list
  return JSON.stringify({ ...g, relations: g.relations.map((r, i) => ({ id: `r${i}`, ...r })) }, null, indent);
}
