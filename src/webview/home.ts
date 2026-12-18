/**
 * The CodeGraph sidebar page (activity bar panel). The extension side is src/host/home.ts.
 *
 * - Open the circuit view.
 * - Show one folder alone: type its path (suggestions as you type, ↑ ↓ to move, Tab to complete, Enter to show) or
 *   walk the folder list below the box, which lists the folders inside the one typed.
 * - Verify and Run & Trace (Compose too when the workspace has a Compose file); a note instead in an untrusted
 *   workspace.
 *
 * Text is set with textContent only: folder names come from the disk.
 */
import { childFolders, matchFolders, normalizeFolder, type SourceFolder } from '../core/analysis/folders';
import type { HomeAction, HomeHostMessage, HomeMessage, HomeState } from '../shared/protocol';
import { setLang, t } from './i18n';
import './home.css';

interface Api {
  postMessage(m: HomeMessage): void;
  getState(): unknown;
  setState(s: unknown): void;
}
declare function acquireVsCodeApi(): Api;
const api: Api =
  typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: () => undefined, getState: () => undefined, setState: () => undefined };

/** Folders listed under the box at once; typing narrows the list. */
const LIST_ROWS = 60;

const ICONS = {
  circuit:
    '<svg viewBox="0 0 16 16"><path d="M3 2.5h4v3H3zM9 10.5h4v3H9zM5 5.5v3.5h6v1.5M11 2.5v8M3 12h3" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  folder: '<svg viewBox="0 0 16 16"><path d="M1.5 3.5h4.5l1.5 1.5h7v8h-13z" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  check: '<svg viewBox="0 0 16 16"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  play: '<svg viewBox="0 0 16 16"><path d="M4.5 2.8v10.4L13 8z" fill="currentColor"/></svg>',
  boxes:
    '<svg viewBox="0 0 16 16"><path d="M1.5 8.5h4v4h-4zM6 8.5h4v4H6zM10.5 8.5h4v4h-4zM6 4h4v4H6z" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>',
  shield: '<svg viewBox="0 0 16 16"><path d="M8 1.5l5.5 2v4c0 3.5-2.5 6-5.5 7-3-1-5.5-3.5-5.5-7v-4z" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  chevron: '<svg viewBox="0 0 16 16"><path d="M6 3.5l4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  up: '<svg viewBox="0 0 16 16"><path d="M8 13V3.5M3.5 8L8 3.5 12.5 8" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** A button with an icon (markup of our own, never from data) and a label. */
function button(cls: string, icon: keyof typeof ICONS | '', label: string, title = ''): HTMLButtonElement {
  const b = el('button', cls);
  b.type = 'button';
  if (icon) {
    const i = el('span', 'icon');
    i.innerHTML = ICONS[icon];
    b.append(i);
  }
  if (label) b.append(el('span', 'label', label));
  if (title) b.title = title;
  return b;
}

class Home {
  private state: HomeState = { lang: document.body.dataset.lang ?? 'en', trusted: true, compose: false, folders: null };
  private root = document.getElementById('home') as HTMLElement;
  private input!: HTMLInputElement;
  private list!: HTMLElement;
  private listTitle!: HTMLElement;
  private note!: HTMLElement;
  private runs!: HTMLElement;
  /** Row picked with ↑ ↓ (-1: none). */
  private active = -1;
  private rows: SourceFolder[] = [];

  constructor() {
    setLang(this.state.lang);
    const saved = api.getState() as { text?: string } | undefined;
    this.build(saved?.text ?? '');
    window.addEventListener('message', (e: MessageEvent<HomeHostMessage>) => this.onMessage(e.data));
    api.postMessage({ type: 'ready' });
  }

  private onMessage(m: HomeHostMessage): void {
    if (m.type === 'state') {
      const lang = this.state.lang;
      this.state = { lang: m.lang, trusted: m.trusted, compose: m.compose, folders: m.folders };
      if (lang !== m.lang) {
        setLang(m.lang);
        this.build(this.input.value);
      }
      this.renderRuns();
      this.renderList();
    } else if (m.type === 'picked') {
      if (m.path === undefined) return this.say(t('homeOutsideWs'));
      this.input.value = m.path;
      this.typed();
      this.show(m.path);
    }
  }

  private build(text: string): void {
    this.root.replaceChildren();

    const hero = el('section', 'hero');
    hero.append(el('p', 'tagline', t('homeTagline')));
    const open = button('primary wide', 'circuit', t('homeOpen'));
    open.dataset.action = 'open';
    open.onclick = () => this.act('open');
    hero.append(open);

    const folder = el('section', 'card folder');
    const head = el('h2');
    const icon = el('span', 'icon');
    icon.innerHTML = ICONS.folder;
    head.append(icon, el('span', '', t('homeFolder')));
    folder.append(head, el('p', 'hint', t('homeFolderHint')));

    const box = el('div', 'box');
    this.input = el('input');
    this.input.type = 'text';
    this.input.spellcheck = false;
    this.input.placeholder = t('homePlaceholder');
    this.input.setAttribute('aria-label', t('homeFolder'));
    this.input.setAttribute('role', 'combobox');
    this.input.setAttribute('aria-controls', 'folders');
    this.input.value = text;
    this.input.oninput = () => this.typed();
    this.input.onkeydown = (e) => this.key(e);
    const browse = button('ghost square', 'folder', '', t('homeBrowse'));
    browse.dataset.role = 'browse';
    browse.onclick = () => api.postMessage({ type: 'browse' });
    box.append(this.input, browse);

    const go = el('div', 'go');
    const show = button('secondary', '', t('homeShow'));
    show.dataset.role = 'show';
    show.onclick = () => this.show(this.input.value);
    const whole = button('link', '', t('homeWhole'));
    whole.dataset.role = 'whole';
    whole.onclick = () => {
      this.input.value = '';
      this.typed();
      this.show('');
    };
    go.append(show, whole);
    this.note = el('p', 'note');
    this.note.setAttribute('role', 'status');

    this.listTitle = el('div', 'list-title');
    this.list = el('ul', 'folders');
    this.list.id = 'folders';
    this.list.setAttribute('role', 'listbox');
    folder.append(box, go, this.note, this.listTitle, this.list);

    this.runs = el('section', 'card runs');

    const foot = el('footer');
    const settings = button('link', '', t('homeSettings'));
    settings.onclick = () => this.act('settings');
    const guide = button('link', '', t('homeGuide'));
    guide.onclick = () => this.act('guide');
    foot.append(settings, el('span', 'dot', '·'), guide);

    this.root.append(hero, folder, this.runs, foot);
    this.renderRuns();
    this.renderList();
  }

  private renderRuns(): void {
    const s = this.runs;
    s.replaceChildren();
    const head = el('h2');
    const icon = el('span', 'icon');
    icon.innerHTML = ICONS.play;
    head.append(icon, el('span', '', t('homeCheckRun')));
    s.append(head);
    if (!this.state.trusted) {
      s.append(el('p', 'hint', t('homeUntrusted')));
      const trust = button('secondary wide', 'shield', t('homeTrust'));
      trust.onclick = () => this.act('trust');
      s.append(trust);
      return;
    }
    const item = (action: HomeAction, icon: keyof typeof ICONS, label: string, hint: string) => {
      const b = button('action', icon, label);
      b.dataset.action = action;
      b.append(el('span', 'sub', hint));
      b.onclick = () => this.act(action);
      s.append(b);
    };
    item('verify', 'check', t('verify'), t('homeVerifyHint'));
    item('runTrace', 'play', t('homeRun'), t('homeRunHint'));
    if (this.state.compose) item('runCompose', 'boxes', t('homeCompose'), t('homeComposeHint'));
  }

  /** The folders under the box: inside the folder typed, else those matching it, else the top ones. */
  private renderList(): void {
    const all = this.state.folders;
    this.list.replaceChildren();
    this.active = -1;
    if (!all) {
      this.rows = [];
      this.listTitle.textContent = t('homeListing');
      return;
    }
    if (!all.length) {
      this.rows = [];
      this.listTitle.textContent = t('homeNoFolders');
      return;
    }
    const q = normalizeFolder(this.input.value);
    const exact = q === '' || all.some((f) => f.path === q);
    const inside = exact ? childFolders(all, q) : [];
    let rows: SourceFolder[];
    if (exact && (inside.length || q === '')) {
      rows = inside;
      this.listTitle.textContent = q ? t('homeInside', { path: q }) : t('homeTop');
    } else {
      rows = matchFolders(all, q, LIST_ROWS);
      this.listTitle.textContent = rows.length ? t('homeMatches') : '';
    }
    this.rows = rows.slice(0, LIST_ROWS);
    if (exact && q) {
      // a way up from the folder typed
      const up = el('li', 'row up');
      up.setAttribute('role', 'option');
      const i = el('span', 'icon');
      i.innerHTML = ICONS.up;
      const parent = q.includes('/') ? q.slice(0, q.lastIndexOf('/')) : '';
      up.append(i, el('span', 'name', parent || t('homeWhole')));
      up.onclick = () => this.walk(parent);
      this.list.append(up);
    }
    for (const f of this.rows) this.list.append(this.row(f, q));
  }

  private row(f: SourceFolder, q: string): HTMLElement {
    const li = el('li', 'row');
    li.setAttribute('role', 'option');
    li.dataset.path = f.path;
    li.title = f.path;
    const i = el('span', 'icon');
    i.innerHTML = ICONS.folder;
    const cut = f.path.lastIndexOf('/');
    const name = el('span', 'name');
    // inside the folder typed, only the name; else the path, its parent dimmed
    if (cut > 0 && !(q && f.path.startsWith(`${q}/`))) name.append(el('span', 'parent', f.path.slice(0, cut + 1)));
    name.append(document.createTextNode(f.path.slice(cut + 1)));
    const count = el('span', 'count', String(f.files));
    count.title = t('homeFiles', { n: f.files });
    const show = button('ghost square show', 'chevron', '', t('homeShow'));
    show.onclick = (e) => {
      e.stopPropagation();
      this.show(f.path);
    };
    li.append(i, name, count, show);
    li.onclick = () => this.walk(f.path);
    li.ondblclick = () => this.show(f.path);
    return li;
  }

  /** Put `path` in the box and list what is inside it. */
  private walk(path: string): void {
    this.input.value = path;
    this.typed();
    this.input.focus();
  }

  private typed(): void {
    api.setState({ text: this.input.value });
    this.say('');
    this.renderList();
  }

  private key(e: KeyboardEvent): void {
    const n = this.rows.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!n) return;
      e.preventDefault();
      this.active = e.key === 'ArrowDown' ? (this.active + 1) % n : (this.active - 1 + n) % n;
      this.mark();
    } else if (e.key === 'Tab' && !e.shiftKey && this.active >= 0) {
      e.preventDefault();
      this.walk(this.rows[this.active].path);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      this.show(this.active >= 0 ? this.rows[this.active].path : this.input.value);
    } else if (e.key === 'Escape' && this.active >= 0) {
      this.active = -1;
      this.mark();
    }
  }

  private mark(): void {
    const rows = [...this.list.querySelectorAll<HTMLElement>('.row:not(.up)')];
    rows.forEach((r, i) => {
      r.classList.toggle('active', i === this.active);
      r.removeAttribute('id');
    });
    const on = rows[this.active];
    if (on) {
      on.id = 'folder-active';
      this.input.setAttribute('aria-activedescendant', on.id);
      on.scrollIntoView({ block: 'nearest' });
    } else this.input.removeAttribute('aria-activedescendant');
  }

  /** Draw folder `text` alone in the circuit view ('' = the whole workspace), if it holds source files. */
  private show(text: string): void {
    const path = normalizeFolder(text);
    const all = this.state.folders;
    if (path && all && !all.some((f) => f.path === path)) return this.say(t('homeNoFolder', { path }), true);
    this.say('');
    api.postMessage({ type: 'showFolder', path });
  }

  private say(text: string, error = false): void {
    this.note.textContent = text;
    this.note.classList.toggle('error', error);
  }

  private act(action: HomeAction): void {
    api.postMessage({ type: 'action', action });
  }
}

new Home();
