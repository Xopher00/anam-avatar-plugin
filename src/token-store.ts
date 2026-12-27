import type { Clock } from "./call-logic.js";

// Anam session tokens and idle video links last an hour.
export const TOKEN_MAX_AGE_MS = 50 * 60_000;
const MINT_TIMEOUT_MS = 40_000;

export interface SessionToken { sessionToken: string; idleVideoUrl?: string; faceState?: string }

/** Holds one unused token ahead of need, for one persona, while it is fresh. */
export class TokenStore {
  private held: { persona: string; token: SessionToken; at: number } | null = null;
  private minting: { persona: string; promise: Promise<SessionToken> } | null = null;

  constructor(
    private clock: Clock,
    private mintToken: (persona: string) => Promise<SessionToken>,
    private onToken: (token: SessionToken) => void,
  ) {}

  has(persona: string): boolean {
    return this.held?.persona === persona && this.clock.now() - this.held.at < TOKEN_MAX_AGE_MS;
  }

  async prefetch(persona: string): Promise<void> {
    if (this.has(persona)) return;
    const token = await this.mint(persona);
    this.held = { persona, token, at: this.clock.now() };
  }

  async take(persona: string): Promise<SessionToken> {
    if (!this.has(persona)) {
      this.held = null;
      await this.prefetch(persona);
    }
    const { token } = this.held!;
    this.held = null;
    return token;
  }

  private mint(persona: string): Promise<SessionToken> {
    if (this.minting?.persona === persona) return this.minting.promise;
    const promise = new Promise<SessionToken>((resolve, reject) => {
      const timeout = this.clock.set(() => reject(new Error("supply did not answer in 40s")), MINT_TIMEOUT_MS);
      this.mintToken(persona).then(resolve, reject).finally(() => this.clock.clear(timeout));
    }).then((token) => {
      this.onToken(token);
      return token;
    });
    const entry = { persona, promise };
    this.minting = entry;
    const done = () => { if (this.minting === entry) this.minting = null; };
    promise.then(done, done);
    return promise;
  }
}
