/** The relay (design §13.2): exported as @pixie/envd/relay, whose grants the hosted control plane signs. */
export { GRANT_TTL_MS, grantAllows, signGrant, verifyGrant, type GrantClaims } from "./grants.js";
export { fingerprint } from "./noise.js";
