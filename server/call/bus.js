// A tiny global event bus so the dashboard (via SSE) can watch live
// call events: transcripts, status, errors. Single-tenant demo scope.
import { EventEmitter } from "node:events";

export const callBus = new EventEmitter();
callBus.setMaxListeners(50);

/** @param {'user'|'agent'|'system'} who */
export function emitTranscript(who, text) {
  callBus.emit("event", { type: "transcript", who, text, ts: Date.now() });
}

export function emitStatus(status, detail) {
  callBus.emit("event", { type: "status", status, detail, ts: Date.now() });
}
