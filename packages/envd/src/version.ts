declare const __ENVD_VERSION__: string | undefined;

/** The version a bundle was built at, which scripts/bundle.mjs writes in; undefined when envd runs from its package. */
export const bundledVersion: string | undefined = typeof __ENVD_VERSION__ === "string" ? __ENVD_VERSION__ : undefined;
