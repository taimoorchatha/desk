// Which chats the owner is typing in, per browser connection. Typing only
// holds other chats' messages back until the owner pauses; it decides when a
// message goes in, never the order, so it is never stored. A connection's
// typing lapses 10 s after its last frame, or when the connection closes.
export const TYPING_LAPSE_MS = 10_000;

export type Typing = ReturnType<typeof createTyping>;

// onLapse is told when nobody is typing in a chat any more.
export function createTyping(onLapse: (thread: string) => void, lapseMs = TYPING_LAPSE_MS) {
  const byConnection = new Map<object, Map<string, Timer>>();

  function isTyping(thread: string): boolean {
    for (const threads of byConnection.values()) {
      if (threads.has(thread)) return true;
    }
    return false;
  }

  function lapse(connection: object, thread: string) {
    byConnection.get(connection)?.delete(thread);
    if (!isTyping(thread)) onLapse(thread);
  }

  function typed(connection: object, thread: string) {
    const threads = byConnection.get(connection) ?? new Map<string, Timer>();
    byConnection.set(connection, threads);
    clearTimeout(threads.get(thread));
    threads.set(thread, setTimeout(() => lapse(connection, thread), lapseMs));
  }

  function closed(connection: object) {
    const threads = byConnection.get(connection) ?? new Map<string, Timer>();
    byConnection.delete(connection);
    for (const [thread, timer] of threads) {
      clearTimeout(timer);
      if (!isTyping(thread)) onLapse(thread);
    }
  }

  return { typed, closed, isTyping };
}
