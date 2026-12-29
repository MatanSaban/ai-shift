import { render } from 'preact';
import './fonts.css';
import './styles.css';
import { bridge, params } from './bridge.ts';
import { App } from './App.tsx';

/** The faces are fetched now and not with the first text, so the bar does not open with empty words and change its width. */
function loadFonts() {
  const faces = [400, 600, 800].map((weight) => `${weight} 12px 'Shift UI'`);
  for (const face of faces) document.fonts.load(face).catch(() => undefined); // failed: the next family is used
}

async function boot() {
  loadFonts();
  const [state, info, update] = await Promise.all([bridge.getState(), bridge.info(), bridge.update('get')]);
  if (params.get('backdrop') === '1') document.documentElement.classList.add('has-backdrop');
  render(<App initial={state} initialUpdate={update} host={info} />, document.getElementById('root')!);
  document.documentElement.dataset.ready = '1';
}

void boot();
