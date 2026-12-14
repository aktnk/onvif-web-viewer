// hls.js does not ship type declarations for its "light" entry point.
// The light build has the same API as the full build, so reuse its types.
declare module 'hls.js/light' {
  export * from 'hls.js';
  export { default } from 'hls.js';
}
