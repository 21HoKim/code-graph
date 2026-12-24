/**
 * Programs made up in memory, and the picture the view makes of one: for tests that need a program of some size, or
 * no more than its shape. The same every time (a fixed seed), without a parser or a browser.
 */
import type { CodeGraph, Entity, Relation } from '../src/core/analysis/model';
import type { Measure } from '../src/webview/layout/labels';
import { layOut } from '../src/webview/layout/layout';
import type { LayoutResult, Pt } from '../src/webview/layout/model';
import { resultOf, sheetOf, type NamedSheet, type SheetOptions } from '../src/webview/layout/sheet';
import { ALL_KINDS, project, type Projection } from '../src/webview/projection';
import { buildTree, type ViewKind } from '../src/webview/tree';
import { pictureOf, type Picture, type PictureInput } from '../src/webview/scene/picture';
import { atOnce } from '../src/shared/slices';

/** Every letter as wide as the next: what is tested does not depend on a font. */
export const measure: Measure = (s) => s.length * 6.5;

/** Numbers from 0 to 1 that look random and are the same every time (mulberry32). */
export function numbers(seed: number): () => number {
  let at = seed;
  return () => {
    at = (at + 0x6d2b79f5) | 0;
    let t = Math.imul(at ^ (at >>> 15), at | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Shape {
  folders: number;
  /** files in each folder, a class in each file */
  files: number;
  /** methods of each class */
  methods: number;
}

/** Folders of files, a class in each, whose methods call one to three others: mostly near ones, as in real code. */
export function madeUp({ folders, files, methods }: Shape): CodeGraph {
  const random = numbers(0x5eed);
  const pick = (n: number) => Math.floor(random() * n);
  const out: CodeGraph['files'] = [];
  const entities: Entity[] = [];
  const relations: Relation[] = [];
  const classId = (f: number, i: number) => `cc:part${f}::Unit${f}_${i}`;
  const seen = new Map<string, Relation>();
  for (let f = 0; f < folders; f++)
    for (let i = 0; i < files; i++) {
      const path = `src/part${f}/Unit${f}_${i}.cpp`;
      out.push({ id: `f:${path}`, path, lang: 'cpp', lines: 20 * methods });
      const at = (line: number) => ({ file: path, line, endLine: line + 8 });
      entities.push({ id: classId(f, i), kind: 'class', sub: 'class', name: `Unit${f}_${i}`, qname: `part${f}::Unit${f}_${i}`, lang: 'cpp', def: { file: path, line: 1, endLine: 10 * methods } });
      for (let m = 0; m < methods; m++) {
        const id = `${classId(f, i)}::step${m}`;
        entities.push({ id, kind: 'function', sub: 'method', name: `step${m}`, qname: id.slice(3), lang: 'cpp', parent: classId(f, i), def: at(10 * m + 1), params: [{ name: 'v', type: 'int' }], returns: 'int' });
        for (let c = 1 + pick(3); c > 0; c--) {
          const r = random();
          const to = `${classId(r < 0.5 ? f : r < 0.85 ? (f + 1) % folders : pick(folders), pick(files))}::step${pick(methods)}`;
          const key = `${id} ${to}`;
          const known = seen.get(key);
          if (known) known.count++;
          else {
            const call: Relation = { kind: 'call', from: id, to, conf: 'exact', count: 1, sites: [{ file: path, line: 10 * m + 2, args: ['v'] }] };
            seen.set(key, call);
            relations.push(call);
          }
        }
      }
    }
  const stats = { files: out.length, entities: entities.length, functions: folders * files * methods, classes: folders * files, relations: relations.length, callSites: relations.length, resolvedCalls: relations.length, unresolvedCalls: 0, parseMs: 0, linkMs: 0 };
  return { schema: 1, root: '/made-up', generatedAt: '', files: out, entities, relations, stats };
}

/** How a program is shown: the containers in `collapse` closed, and anything else as the view has it by default. */
export type Showing = { collapse?: string[] } & Partial<SheetOptions>;

/** What a program shows at a level, and the sheet it is laid out on. */
export function shown(graph: CodeGraph, level: ViewKind, { collapse = [], ...options }: Showing = {}): { proj: Projection; named: NamedSheet } {
  const proj = project(buildTree(graph, 'files'), graph, { level, expand: new Set(), collapse: new Set(collapse), kinds: new Set(ALL_KINDS), minConf: 'guess' });
  return { proj, named: atOnce(sheetOf(proj, { style: 'circuit', dir: 'RIGHT', measure, counts: () => '2 fn', ...options })) };
}

/** The corners of every wire of a layout. */
export function routesOf({ lines: { ids, first, points } }: LayoutResult): Map<string, Pt[]> {
  return new Map(ids.map((id, i) => [id, Array.from({ length: first[i + 1] - first[i] }, (_, k) => ({ x: points[2 * (first[i] + k)], y: points[2 * (first[i] + k) + 1] }))]));
}

export interface Drawn {
  graph: CodeGraph;
  proj: Projection;
  layout: LayoutResult;
  /** what the picture was made of: made again with an overlay or a run in it */
  input: PictureInput;
  pic: Picture;
}

/** What the view draws of a program at a level, laid out here. */
export function drawn(graph: CodeGraph, level: ViewKind, showing: Showing = {}): Drawn {
  const { proj, named } = shown(graph, level, showing);
  const layout = resultOf(named, atOnce(layOut(named.sheet)));
  const input: PictureInput = { proj, layout, style: 'circuit', dir: 'RIGHT', measure, counts: () => '2 fn' };
  return { graph, proj, layout, input, pic: atOnce(pictureOf(input)) };
}
