// What the panel offers the call page. The page asks for it with comlink.
import type { PersonaRecord, SavePersona } from "./personas.js";

export type Orientation = "portrait" | "landscape";
export interface SessionToken { sessionToken: string; idleVideoUrl?: string; faceState?: string }
export interface Voice { id: string; name: string; sampleUrl?: string }
export interface CallRecord {
  kind: "start" | "end";
  label: string;
  sessionKey: string;
  durationSec?: number;
  reason?: string;
  anamSessionIds?: string[];
}

/** OpenClaw's `agent` event, as far as the call page shows it. */
export interface AgentEvent {
  sessionKey?: string;
  stream: string;
  data?: { phase?: string; name?: string };
}

export interface Opening {
  version: string;
  chatKey?: string;
  /** The header button asks for a call, not only for the page. */
  startAtOnce: boolean;
}

export interface Host {
  open(): Opening;
  onAgentEvent(listener: (event: AgentEvent) => void): void;
  /** Without it OpenClaw leaves out some of a chat's agent events. */
  follow(sessionKey: string): Promise<void>;
  startSession(input: { persona: string; orientation: Orientation; sessionKey?: string }): Promise<SessionToken>;
  callShown(inCall: boolean): void;
  sessionOpened(sessionId: string): void;
  endSession(sessionId: string): Promise<void>;
  record(record: CallRecord): Promise<void>;
  log(text: string): Promise<void>;
  personas(): Promise<PersonaRecord[]>;
  savePersona(input: SavePersona): Promise<PersonaRecord>;
  voices(search: string): Promise<Voice[]>;
  agentIds(): Promise<string[]>;
}
