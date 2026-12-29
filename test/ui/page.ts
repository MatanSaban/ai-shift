// Renders parts of the interface without a browser: enough of a page for Preact and no more. How it looks is checked
// with the pictures of scripts/shots.mjs; here it is about what is there at all, and what a click sends.
import { build } from 'esbuild';
import path from 'node:path';
import type { AppState, UiAction } from '../../src/shared/contract.ts';
import { NO_UPDATES, type UpdateState, type UpdateVerb } from '../../src/shared/ui-bridge.ts';

class PageNode {
  localName: string;
  nodeType: number;
  data: unknown = '';
  childNodes: PageNode[] = [];
  parentNode: PageNode | null = null;
  attributes: Array<{ name: string; value: string }> = [];
  style = {};
  onEvent = new Map<string, (e: object) => void>();
  constructor(localName: string, nodeType = 1) {
    this.localName = localName;
    this.nodeType = nodeType;
  }
  get firstChild(): PageNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): PageNode | null {
    const all = this.parentNode?.childNodes ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  insertBefore(node: PageNode, before: PageNode | null): PageNode {
    node.remove();
    const at = before ? this.childNodes.indexOf(before) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: PageNode): void { node.remove(); }
  remove(): void {
    const all = this.parentNode?.childNodes;
    if (all) all.splice(all.indexOf(this), 1);
    this.parentNode = null;
  }
  setAttribute(name: string, value: unknown): void {
    this.removeAttribute(name);
    this.attributes.push({ name, value: String(value) });
  }
  removeAttribute(name: string): void { this.attributes = this.attributes.filter((a) => a.name !== name); }
  getAttribute(name: string): string | null { return this.attributes.find((a) => a.name === name)?.value ?? null; }
  addEventListener(name: string, f: (e: object) => void): void { this.onEvent.set(name, f); }
  removeEventListener(name: string): void { this.onEvent.delete(name); }
  closest(): null { return null; }
  focus(): void {}
  getBoundingClientRect(): object { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
}

export type { PageNode };

interface Bundle {
  h(...args: unknown[]): unknown;
  render(what: unknown, where: PageNode): void;
  act(f: () => void): void;
  AppCtx: { Provider: unknown };
  makeT(lang: 'he' | 'en', page: boolean): unknown;
  [component: string]: unknown;
}

const SRC = path.resolve(import.meta.dirname, '../../src');

async function bundle(components: Record<string, string>): Promise<Bundle> {
  const lines = Object.entries({ ...components, AppCtx: 'ctx.ts', makeT: 'i18n.ts' }).map(([name, file]) => `export { ${name} } from './renderer/${file}';`);
  const out = await build({
    stdin: { contents: ["export { h, render } from 'preact';", "export { act } from 'preact/test-utils';", ...lines].join('\n'), resolveDir: SRC, loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic', jsxImportSource: 'preact', loader: { '.css': 'empty', '.png': 'dataurl', '.jpg': 'dataurl' },
    define: { __SHIFT_DEV__: 'true', __SHIFT_CHANNEL__: '"test"', __SHIFT_VERSION__: '"0.0.0"' },
  });
  const make = (name: string): PageNode => new PageNode(name);
  Object.assign(globalThis, {
    window: globalThis,
    location: { search: '?freeze=1' },
    document: { createElement: make, createElementNS: (_ns: string, name: string) => make(name), createTextNode: (data: unknown) => Object.assign(new PageNode('#text', 3), { data }), addEventListener() {}, removeEventListener() {} },
    addEventListener() {}, removeEventListener() {}, screen: { availWidth: 1920 },
    ResizeObserver: class { observe(): void {} unobserve(): void {} disconnect(): void {} },
  });
  return await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].contents).toString('base64')}`) as Bundle;
}

export interface Page {
  /** what the components sent to the engine */
  sent: UiAction[];
  /** what the components copied */
  copied: string[];
  /** what the updater says from the next `show` on, and what the components told it */
  update: UpdateState;
  told: UpdateVerb[];
  /** with `other`: opened anew, with these props */
  show(state: AppState, lang?: 'he' | 'en', other?: object): void;
  /** everything on the page, or in this part of it */
  text(part?: PageNode): string;
  /** the parts with this value in this attribute (`data-act` if none is named) */
  all(value: string, attribute?: string): PageNode[];
  /** every `data-act` that is there */
  acts(): string[];
  click(part: PageNode | undefined): void;
  /** the field now has this text, as if it was typed */
  type(part: PageNode | undefined, value: string): void;
}

/** A page with one component of src/renderer. */
export async function openPage(component: string, file: string, props: object = {}): Promise<Page> {
  const m = await bundle({ [component]: file });
  const root = new PageNode('div');
  const sent: UiAction[] = [];
  const told: UpdateVerb[] = [];
  const text = (n: PageNode): string => (n.nodeType === 3 ? String(n.data) : n.childNodes.map(text).join(n.localName === 'span' || n.localName === 'bdi' ? '' : ' ')).replace(/\s+/g, ' ');
  const walk = (n: PageNode): PageNode[] => [n, ...n.childNodes.flatMap(walk)];
  const page: Page = {
    sent,
    copied: [],
    update: NO_UPDATES,
    told,
    show(state, lang = 'en', other) {
      if (other) {
        props = other;
        m.act(() => m.render(null, root));
      }
      const ctx = { state, lang, t: m.makeT(lang, true), now: state.now, host: { host: 'browser', mock: 'normal', frozen: true }, dispatch: (a: UiAction) => void sent.push(a), copy: async (text: string) => void page.copied.push(text), copyPrompt: async () => null, update: page.update, tellUpdater: (verb: UpdateVerb) => void told.push(verb), typing() {}, clearSearch: { current: null } };
      m.act(() => m.render(m.h(m.AppCtx.Provider, { value: ctx }, m.h(m[component], props)), root));
    },
    text: (part = root) => text(part).trim(),
    all: (value, attribute = 'data-act') => walk(root).filter((n) => n.getAttribute(attribute) === value),
    acts: () => walk(root).flatMap((n) => n.getAttribute('data-act') ?? []),
    click(part) {
      if (!part) throw new Error('there is nothing to click');
      m.act(() => part.onEvent.get('click')?.call(part, { type: 'click', currentTarget: part, target: part, preventDefault() {}, stopPropagation() {} }));
    },
    type(part, value) {
      if (!part) throw new Error('there is no field');
      m.act(() => part.onEvent.get('input')?.call(part, { type: 'input', currentTarget: { value }, target: { value } }));
    },
  };
  return page;
}
