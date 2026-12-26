// Anam session tokens and idle video links last an hour.
export const TOKEN_MAX_AGE_MS = 50 * 60_000;
const MINT_TIMEOUT_MS = 40_000;
/** Holds one unused token ahead of need, for one persona, while it is fresh. */
export class TokenStore {
    clock;
    mintToken;
    onToken;
    held = null;
    minting = null;
    constructor(clock, mintToken, onToken) {
        this.clock = clock;
        this.mintToken = mintToken;
        this.onToken = onToken;
    }
    has(persona) {
        return this.held?.persona === persona && this.clock.now() - this.held.at < TOKEN_MAX_AGE_MS;
    }
    async prefetch(persona) {
        if (this.has(persona))
            return;
        const token = await this.mint(persona);
        this.held = { persona, token, at: this.clock.now() };
    }
    async take(persona) {
        if (!this.has(persona)) {
            this.held = null;
            await this.prefetch(persona);
        }
        const { token } = this.held;
        this.held = null;
        return token.sessionToken;
    }
    mint(persona) {
        if (this.minting?.persona === persona)
            return this.minting.promise;
        const promise = new Promise((resolve, reject) => {
            const timeout = this.clock.set(() => reject(new Error("supply did not answer in 40s")), MINT_TIMEOUT_MS);
            this.mintToken(persona).then(resolve, reject).finally(() => this.clock.clear(timeout));
        }).then((token) => {
            this.onToken(token);
            return token;
        });
        const entry = { persona, promise };
        this.minting = entry;
        const done = () => { if (this.minting === entry)
            this.minting = null; };
        promise.then(done, done);
        return promise;
    }
}
