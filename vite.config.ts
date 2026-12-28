import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';
import { fileURLToPath } from 'node:url';
import { channelName, defines, distName, interfaceFont } from './scripts/build-env.mjs';
import { brandOf } from './src/shared/brand.ts';

const root = fileURLToPath(new URL('./src/renderer', import.meta.url));

/** What index.html needs beyond Vite: the name of the app, and a looser policy for the dev server only. */
function page(productName: string): Plugin {
  return {
    name: 'shift-page',
    transformIndexHtml: {
      order: 'post',
      handler(html, { server }) {
        const named = html.replace('%PRODUCT_NAME%', productName);
        // hot reload adds inline styles and opens a web socket
        return server ? named.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:* ws://127.0.0.1:*") : named;
      },
    },
  };
}

/**
 * `vite build` = the RELEASE renderer (dist/renderer); `vite build --mode development` = the DEV one
 * (dist-dev/renderer: mock engine, page address options, source maps). The dev server is always DEV.
 * See src/shared/build.ts. SHIFT_DIST, SHIFT_CHANNEL and SHIFT_FONT: scripts/build-env.mjs.
 */
export default defineConfig(({ mode }) => {
  const dev = mode !== 'production';
  const font = interfaceFont();
  console.log(font.says);
  return {
    root,
    base: './',
    plugins: [preact(), page(brandOf(channelName(dev)).productName)],
    define: defines(dev),
    resolve: { alias: { 'interface-font': font.css } }, // the swap point: src/renderer/fonts.css
    build: {
      outDir: fileURLToPath(new URL(`./${distName(dev)}/renderer`, import.meta.url)),
      emptyOutDir: true,
      target: 'chrome140',
      assetsInlineLimit: 0,
      minify: !dev,
      sourcemap: dev,
    },
    server: { host: '127.0.0.1' },
    preview: { host: '127.0.0.1' },
  };
});
