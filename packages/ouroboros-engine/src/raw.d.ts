/** A file imported with `?raw` is its text: vitest reads it so, and the bundle script's raw plugin does too. */
declare module "*?raw" {
  const text: string;
  export default text;
}
