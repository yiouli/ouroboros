/** The `x-env` schema version this package reads. See docs/environments/spec-reference.md. */
export const SPEC_VERSION = 1;

export * from "./types.js";
export { parseDuration } from "./duration.js";
export { claimsOf, DEFAULT_SYNC_EXCLUDE, normalize } from "./normalize.js";
export { loadSpec, SpecError, REPO_COMPOSE_FILES, toRepoRelative, type LoadedSpec, type SpecFs, type SpecSource } from "./load.js";
export { check, checkRendered, renderedHostPaths, hasErrors, CAP_ADD_ALLOWLIST, POLICY_FEATURES, type CheckPolicy, type PolicyFeature } from "./check.js";
export { envKey, envSlug, isDnsLabel, isHostname, SLUG_BASE_MAX } from "./identity.js";
export { envDomain, formatVars, hostAliases, interpolate, routeHost, routeUrl, tokenName, tokenVars, type TokenInput } from "./tokens.js";
export { activeServices, buildDigest, buildInputs, computeDigests, imageRef } from "./digest.js";
export { selectServices } from "./select.js";
export { pinImages, type ImagePin } from "./pin.js";
export { baseImageMb, estimateEnv, type ContextFile, type EnvEstimate, type EnvNeed, type VmNeed } from "./estimate.js";
export { compile, compileVars, summarize, edgeCaddyfile, planBuilds, COMPILED_FILES, EDGE_IMAGE, EDGE_PORT, EDGE_SERVICE, type TokenContext } from "./compile.js";
