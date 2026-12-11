import type { PublicProvider, ProviderState } from "./types.js";

/**
 * The test provider (design §9.5, increment 28): no client at all. The harness sends requests straight to the
 * public listener's port, as a provider's client would.
 */
export function directProvider(): PublicProvider {
  const state: ProviderState = { connected: true };
  return {
    name: "direct",
    async start() {},
    async stop() {},
    state: () => ({ ...state }),
    onState() {},
  };
}
