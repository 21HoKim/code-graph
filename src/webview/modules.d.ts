/** What the page imports that is not TypeScript, bundled by scripts/build.mjs. */
declare module '*.css';

/** A module bundled on its own and imported as its source text (`inlineWorker`): a worker's code. */
declare module '*?worker' {
  const source: string;
  export default source;
}
