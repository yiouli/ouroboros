/**
 * A provider of public addresses (design §9.5): a client that dials out to pixie.ai and
 * hands every request for its names to the public listener on this machine.
 */
export interface PublicProvider {
  readonly name: "direct" | "pixie";
  /** Starts the client, pointed at the public listener's port. */
  start(listenerPort: number): Promise<void>;
  stop(): Promise<void>;
  /** Whether the client holds its connection to the provider, and the provider's last error when it doesn't. */
  state(): ProviderState;
  onState(cb: (s: ProviderState) => void): void;
}

export interface ProviderState { connected: boolean; error?: string }
