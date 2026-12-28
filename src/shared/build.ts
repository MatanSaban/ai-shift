// Release or development build. `__SHIFT_DEV__` is replaced at build time (scripts/build-main.mjs and
// vite.config.ts): false in the release build, so everything behind `DEV` (the mock engine, the smoke
// runs, the SHIFT_* developer switches) is dropped from the output, not only skipped at run time.
// Not defined at all under plain `node --test` and the inspection CLI, which count as development.
//
// - Use it directly at each site (`DEV ? env.SHIFT_X : undefined`, `if (DEV && ...)`): a helper that
//   takes the switch name as an argument would keep the name in the release output.
// - A main-process file that IMPORTS a dev-only module (main.ts, engineHost.ts) uses the imports in ONE
//   expression that tests `__SHIFT_DEV__` itself: esbuild decides about unused imports file by file,
//   before it knows the value of `DEV` from here.
// scripts/check-clean.mjs runs at the end of `npm run build` and fails it when anything is left.
declare global {
  const __SHIFT_DEV__: boolean | undefined;
}

export const DEV: boolean = typeof __SHIFT_DEV__ === 'undefined' ? true : __SHIFT_DEV__;
