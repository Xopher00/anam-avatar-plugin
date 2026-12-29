// Spoken words must stay out of these lines: supply keeps them for a month.

type Values = Record<string, string | number | undefined>;
interface Timed { from: number; values: Values }
type TurnStep = "acceptedMs" | "firstTextMs" | "firstSpokenMs";
type ChangeStep = "oldClosedMs" | "supplyEndedMs" | "tokenMs" | "readyMs" | "pictureMs";

export class CallTiming {
  private turn: Timed | undefined;
  private change: Timed | undefined;
  private turns = 0;
  private speechEndedAt: number | undefined;

  private now: () => number;
  private log: (text: string) => void;
  constructor(now: () => number, log: (text: string) => void) {
    this.now = now;
    this.log = log;
  }

  speechStarted() { this.speechEndedAt = undefined; }
  speechEnded() { this.speechEndedAt = this.now(); }

  /** Counts from the end of speech when Anam reported it, else from the words. */
  startTurn(input: "spoken" | "typed") {
    this.endTurn("new words came first");
    const now = this.now();
    const ended = input === "spoken" ? this.speechEndedAt : undefined;
    this.speechEndedAt = undefined;
    this.turn = {
      from: ended ?? now,
      values: { turn: ++this.turns, input, ...(ended === undefined ? {} : { transcriptMs: now - ended }) },
    };
    return this.turns;
  }

  /** An answer from the gateway can arrive after newer words, so it names its turn. */
  turnStep(step: TurnStep, turn = this.turns) {
    if (turn === this.turns) this.mark(this.turn, step);
  }

  // The SDK has no event for first audio; its transcript of the persona is the nearest thing.
  personaSpeaks() {
    if (this.turn?.values.firstTextMs === undefined) return;
    this.turnStep("firstSpokenMs");
    this.endTurn("spoken");
  }

  endTurn(outcome: string, turn = this.turns) {
    if (turn !== this.turns) return;
    this.write("turn", this.turn, { outcome });
    this.turn = undefined;
  }

  startChange(reason: string) {
    this.endChange("overtaken");
    this.change = { from: this.now(), values: { reason: reason.slice(0, 200) } };
  }

  changeStep(step: ChangeStep, extra: Values = {}) {
    if (!this.change) return;
    this.mark(this.change, step);
    Object.assign(this.change.values, extra);
    // Anam reports the picture and the ready session in either order.
    const { readyMs, pictureMs } = this.change.values;
    if (readyMs !== undefined && pictureMs !== undefined) this.endChange("picture shown");
  }

  endChange(outcome: string, extra: Values = {}) {
    this.write("session change", this.change, { ...extra, outcome });
    this.change = undefined;
  }

  private mark(timed: Timed | undefined, step: string) {
    if (timed) timed.values[step] ??= this.now() - timed.from;
  }

  private write(name: string, timed: Timed | undefined, last: Values) {
    if (timed) this.log(`${name} ${JSON.stringify({ ...timed.values, ...last })}`);
  }
}
