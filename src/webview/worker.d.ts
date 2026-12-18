/** A module bundled on its own and imported as its source text (scripts/build.mjs `inlineWorker`): a worker's code. */
declare module '*?worker' {
  const source: string;
  export default source;
}
