// The order of things in an open meeting, kept apart from React so it can be tested: one question at a time,
// "Ask everyone" as a queue that goes on once each answer was said, and Stop / End dropping what is under way.
// The screen supplies the effects (`FlowIo`) with each call; a queue keeps the effects of the call that started it.
import type { AgentReply } from "./chat.ts";

export interface FlowIo {
  /** Sends one question to the core. */
  ask(question: string, to: string | null, signal: AbortSignal): Promise<AgentReply>;
  /** Reads a reply aloud. Resolves when it was said, stopped, or at once when the voice is off; never rejects. */
  say(reply: AgentReply): Promise<void>;
  /** The question is on its way: show it. */
  onAsk(question: string, to: string | null): void;
  onReply(reply: AgentReply): void;
  /** The question failed. Not called for a question the user stopped. `retry` asks it again and, in a round, goes on
   * with the agents after it and the round's end; false (and nothing happens) when the meeting is not free. */
  onFailed(error: unknown, question: string, to: string | null, retry: () => boolean): void;
}

export interface MeetingFlow {
  /** True while a question waits for its answer. */
  busy(): boolean;
  open(): void;
  /** Ends the meeting: drops the question in flight and the queue. Nothing is asked until `open` again. */
  close(): void;
  /** Asks one question. False (and nothing happens) when the meeting is not open or a question is still waiting. */
  ask(io: FlowIo, question: string, to: string | null): boolean;
  /** Asks each of `names` the same question, one after the other, each once the answer before it was said. `onDone` runs once the last answer was said, unless the round was cut short (a question of the user's, Stop, End). */
  askEach(io: FlowIo, question: string, names: readonly string[], onDone?: () => void): boolean;
  /** Drops the question in flight and the queue. The meeting stays open. */
  stop(): void;
  /** Drops only the queue: the answer under way still arrives, nobody is asked after it. */
  clearQueue(): void;
}

export function createMeetingFlow(startOpen = false): MeetingFlow {
  let isOpen = startOpen;
  let inFlight: AbortController | null = null;
  let queue: string[] = [];
  let roundDone: (() => void) | null = null;
  const run = (io: FlowIo, question: string, to: string | null): void => {
    const abort = new AbortController();
    inFlight = abort;
    io.onAsk(question, to);
    io.ask(question, to, abort.signal).then(
      (reply) => {
        if (inFlight !== abort) return; // stopped or ended meanwhile
        inFlight = null;
        io.onReply(reply);
        void io.say(reply).then(() => {
          // The user may have asked something, stopped the voice or ended the meeting while it spoke.
          if (!isOpen || inFlight !== null) return;
          const next = queue.shift();
          if (next !== undefined) { run(io, question, next); return; }
          const done = roundDone;
          roundDone = null;
          done?.();
        });
      },
      (error: unknown) => {
        if (inFlight !== abort) return;
        inFlight = null;
        const rest = queue;
        const done = roundDone;
        queue = [];
        roundDone = null;
        const retry = (): boolean => {
          if (!free()) return false;
          queue = rest;
          roundDone = done;
          run(io, question, to);
          return true;
        };
        io.onFailed(error, question, to, retry);
      },
    );
  };
  const free = () => isOpen && inFlight === null;
  const stop = () => {
    inFlight?.abort();
    inFlight = null;
    queue = [];
    roundDone = null;
  };
  return {
    busy: () => inFlight !== null,
    open: () => { isOpen = true; },
    close: () => { stop(); isOpen = false; },
    ask(io, question, to) {
      if (!free()) return false;
      queue = [];
      roundDone = null;
      run(io, question, to);
      return true;
    },
    askEach(io, question, names, onDone) {
      const [first, ...rest] = names;
      if (!free() || first === undefined) return false;
      queue = rest;
      roundDone = onDone ?? null;
      run(io, question, first);
      return true;
    },
    stop,
    clearQueue: () => { queue = []; roundDone = null; },
  };
}
