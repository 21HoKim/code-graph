/** What the page tells the engine (scene.ts → engine.ts), in a worker or not. What the engine says: fronts.ts `Placed`. */
import type { Engine, Live, Start } from './engine';
import type { Over, SceneState } from './paint';
import type { Picture } from './picture';
import type { PinValues } from './pinned';
import type { Theme } from './theme';
import type { Value } from './values';

export interface Camera {
  x: number;
  y: number;
  k: number;
}

export type SceneMessage =
  | { t: 'theme'; theme: Theme }
  | { t: 'size'; w: number; h: number; dpr: number }
  | { t: 'camera'; camera: Camera }
  | { t: 'picture'; pic: Picture; no: number; state: SceneState; camera: Camera; start?: Start }
  | { t: 'turned'; i: number }
  | { t: 'expect' }
  | { t: 'state'; state: Partial<SceneState> }
  | { t: 'live'; list: Live[] }
  | { t: 'blink'; i: number; color: string }
  | { t: 'values'; list: Value[]; stay: boolean }
  | { t: 'clear' }
  | { t: 'pins'; list: (PinValues & { i: number })[] }
  | { t: 'over'; over: Over }
  | { t: 'cursor'; i?: number }
  // asked by tests
  | { t: 'pixels'; id?: number }
  | { t: 'stats'; id?: number }
  | { t: 'settled'; id?: number }
  | { t: 'shown'; id?: number };

/** Does what a message says; the answer to one that asks. */
export function handle(e: Engine, m: SceneMessage): unknown {
  switch (m.t) {
    case 'theme':
      return e.setTheme(m.theme);
    case 'size':
      return e.setSize(m.w, m.h, m.dpr);
    case 'camera':
      return e.setCamera(m.camera);
    case 'picture':
      return e.setPicture(m.pic, m.no, m.state, m.camera, m.start);
    case 'turned':
      return e.turned(m.i);
    case 'expect':
      return e.expect();
    case 'state':
      return e.setState(m.state);
    case 'live':
      return e.setLive(m.list);
    case 'blink':
      return e.blink(m.i, m.color);
    case 'values':
      return e.addValues(m.list, m.stay);
    case 'clear':
      return e.clearValues();
    case 'pins':
      return e.setPinValues(m.list);
    case 'over':
      return e.setOver(m.over);
    case 'cursor':
      return e.setCursor(m.i);
    case 'pixels':
      return e.pixels();
    case 'stats':
      return { ...e.stats };
    case 'settled':
      return e.settled();
    case 'shown':
      return e.shown();
  }
}
