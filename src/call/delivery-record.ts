/**
 * The delivery record for one answer: what the agent wrote, what was handed
 * to Anam talk streams, what Anam confirmed, and what the persona was
 * reported to have spoken. Later steps (correlation, data-channel gate,
 * delivery-failure resend, changeover remainder) implement against this
 * record instead of each keeping its own markers, so the same words cannot
 * be spoken twice by two mechanisms.
 *
 * Policy encoded here, pending the user's final call: repeat a little rather
 * than leave a gap. When spoken progress cannot be matched exactly to the
 * answer text, the remainder starts at the beginning of the sentence that
 * was being spoken, so up to one sentence may repeat and none is skipped.
 */

export type DeliveryStreamState = "open" | "ended" | "interrupted" | "delivery-failed";

export interface DeliveryStream {
  correlationId: string;
  state: DeliveryStreamState;
  /** Text handed to this stream. */
  sent: string;
  /** Text from this stream whose delivery Anam confirmed. A prefix of sent. */
  confirmed: string;
}

export interface DeliveryRecord {
  /** Everything the agent wrote for this answer, appended before any gating. */
  text: string;
  /** Everything handed to talk streams, in order. A prefix of text. */
  sent: string;
  /** Everything whose delivery Anam confirmed, in order. A prefix of sent. */
  confirmed: string;
  /** Persona-reported spoken text, as Anam reported it (may differ in form). */
  spoken: string;
  /** The agent finished writing this answer. */
  complete: boolean;
  /** the user interrupted, typed over, or stopped this answer: speak no more of it. */
  dropped: boolean;
  streams: DeliveryStream[];
}

export function newDeliveryRecord(): DeliveryRecord {
  return { text: "", sent: "", confirmed: "", spoken: "", complete: false, dropped: false, streams: [] };
}

/** The agent wrote more. Always record first, before any decision to speak. */
export function recordText(record: DeliveryRecord, piece: string): void {
  record.text += piece;
}

/** A talk stream was created for this answer. */
export function recordStream(record: DeliveryRecord, correlationId: string): DeliveryStream {
  const stream: DeliveryStream = { correlationId, state: "open", sent: "", confirmed: "" };
  record.streams.push(stream);
  return stream;
}

export function streamOf(record: DeliveryRecord, correlationId: string): DeliveryStream | undefined {
  return record.streams.find((stream) => stream.correlationId === correlationId);
}

/** True when an event carrying this correlation id belongs to this answer. */
export function belongsTo(record: DeliveryRecord, correlationId: string): boolean {
  return streamOf(record, correlationId) !== undefined;
}

/** A piece was handed to the named stream. */
export function recordSent(record: DeliveryRecord, correlationId: string, piece: string): void {
  const stream = streamOf(record, correlationId) ?? recordStream(record, correlationId);
  stream.sent += piece;
  record.sent += piece;
}

/** Anam confirmed delivery of a piece from the named stream. */
export function recordConfirmed(record: DeliveryRecord, correlationId: string, piece: string): void {
  const stream = streamOf(record, correlationId) ?? recordStream(record, correlationId);
  stream.confirmed += piece;
  record.confirmed += piece;
}

/** The persona was reported to have spoken this text. */
export function recordSpoken(record: DeliveryRecord, piece: string): void {
  record.spoken += piece;
}

export function markStream(record: DeliveryRecord, correlationId: string, state: DeliveryStreamState): void {
  const stream = streamOf(record, correlationId);
  if (stream) stream.state = state;
}

/**
 * Text handed to streams but not confirmed: the only part a delivery-failure
 * resend may repeat. Confirmed text is never resent.
 */
export function unconfirmedTail(record: DeliveryRecord): string {
  return record.sent.startsWith(record.confirmed) ? record.sent.slice(record.confirmed.length) : record.sent;
}

/** Text written but not yet handed to any stream. */
export function unsentTail(record: DeliveryRecord): string {
  return record.text.startsWith(record.sent) ? record.text.slice(record.sent.length) : "";
}

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

interface Unit { start: number; text: string }

/** Sentences and lines: a table row or code line is one unit, like a sentence. */
function units(text: string): Unit[] {
  const found: Unit[] = [];
  const pattern = /[^.!?\n]+(?:[.!?]+["')\]]*)?/g;
  for (const match of text.matchAll(pattern)) {
    if (match[0].trim()) found.push({ start: match.index, text: match[0] });
  }
  return found;
}

/**
 * What still has to be spoken of `text`, given the persona-reported
 * `spokenText`: from the start of the first sentence not fully spoken.
 * Matching is word by word; where Anam's reported form differs from the
 * written form (numbers read out, symbols dropped), matching stops at that
 * sentence and it repeats whole. Repeat a little, never gap.
 */
export function remainder(text: string, spokenText: string): string {
  if (!spokenText.trim()) return text;
  const spokenWords = words(spokenText);
  let matched = 0;
  for (const unit of units(text)) {
    const unitWords = words(unit.text);
    if (unitWords.length === 0) continue;
    const fullySpoken = unitWords.every((word, i) => spokenWords[matched + i] === word);
    if (!fullySpoken) return text.slice(unit.start).trimStart();
    matched += unitWords.length;
  }
  return "";
}

/** The changeover remainder for a whole record. A dropped answer has none. */
export function recordRemainder(record: DeliveryRecord): string {
  return record.dropped ? "" : remainder(record.text, record.spoken);
}
