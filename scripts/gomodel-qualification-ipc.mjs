// One pull at a time per stream keeps the inherited IPC bounded by the
// downstream reader. Neither HTTP listener can name arbitrary IPC operations.
const requestIdentity = /^[a-zA-Z0-9_-]{1,128}$/;

export function createQualificationPeer(channel, dispatch, openStream, timeoutMs = 5000) {
  let sequence = 0;
  const pending = new Map();
  const streams = new Map();
  const activeCalls = new Map();

  const send = message => { if (channel.connected) channel.send(message, () => {}); };
  channel.on("disconnect", () => {
    for (const controller of activeCalls.values()) controller.abort();
    for (const controller of streams.values()) controller.abort();
    for (const finish of pending.values()) finish(undefined);
  });

  async function invoke(op, input, signal) {
    if (openStream === false) return dispatch(op, input, signal);
    if (op === "stream-open") {
      if (streams.size >= 8 || streams.has(input.id)) throw new Error();
      const controller = new AbortController();
      streams.set(input.id, controller);
      try {
        const stream = await openStream(input.op, input.input, controller.signal);
        controller.signal.throwIfAborted();
        if (stream.status === 401) {
          streams.delete(input.id);
          return { status: 401 };
        }
        controller.iterator = stream.body[Symbol.asyncIterator]();
        const requestId = stream.requestId;
        return { type: stream.type, ...(typeof requestId === "string" && requestIdentity.test(requestId) && { requestId }) };
      } catch (error) {
        streams.delete(input.id);
        throw error;
      }
    }
    if (op === "stream-next") {
      const controller = streams.get(input.id);
      if (!controller?.iterator) throw new Error();
      try {
        const next = await controller.iterator.next();
        if (next.done) {
          streams.delete(input.id);
          return { done: true };
        }
        return { chunk: Buffer.from(next.value).toString("base64") };
      } catch (error) {
        streams.delete(input.id);
        controller.abort();
        throw error;
      }
    }
    if (op === "stream-close") {
      const controller = streams.get(input.id);
      streams.delete(input.id);
      controller?.abort();
      await controller?.iterator?.return?.();
      return { done: true };
    }
    return dispatch(op, input, signal);
  }

  channel.on("message", async message => {
    if (message.type === "reply") {
      pending.get(message.id)?.(message.result);
      return;
    }
    if (message.type === "cancel") {
      activeCalls.get(message.id)?.abort();
      return;
    }
    if (message.type !== "call") return;
    const cancellation = message.cancellable ? new AbortController() : undefined;
    if (cancellation) activeCalls.set(message.id, cancellation);
    let result;
    try { result = await invoke(message.op, message.input, cancellation?.signal); }
    catch { result = { status: 502, body: null }; }
    finally { if (cancellation) activeCalls.delete(message.id); }
    send({ type: "reply", id: message.id, result });
  });

  function call(op, input, deadlineMs = timeoutMs, signal) {
    signal?.throwIfAborted();
    if (!channel.connected) return Promise.reject(new Error("Private relay unavailable"));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const finish = result => {
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (result === undefined) reject(new Error("Private relay unavailable"));
        else resolve(result);
      };
      const cancellable = deadlineMs === null && signal !== undefined;
      const abort = () => {
        if (cancellable) send({ type: "cancel", id });
        finish(undefined);
      };
      // Turn-owned transfers already have a cancellation signal. Other calls
      // keep the existing per-operation deadline.
      const timer = deadlineMs === null ? undefined : setTimeout(abort, deadlineMs);
      signal?.addEventListener("abort", abort, { once: true });
      pending.set(id, finish);
      send({ type: "call", id, op, input, ...(cancellable && { cancellable }) });
    });
  }

  async function stream(op, input, signal, {
    openTimeoutMs = timeoutMs, pullTimeoutMs = timeoutMs, reportUnauthorized = false,
  } = {}) {
    signal.throwIfAborted();
    const id = ++sequence;
    const close = () => { void call("stream-close", { id }, openTimeoutMs === null && pullTimeoutMs === null ? null : timeoutMs).catch(() => {}); };
    signal.addEventListener("abort", close, { once: true });
    try {
      const result = await call("stream-open", { id, op, input }, openTimeoutMs, signal);
      signal.throwIfAborted();
      if (reportUnauthorized && result.status === 401) {
        signal.removeEventListener("abort", close);
        return { status: 401 };
      }
      if (result.type !== "text/event-stream") throw new Error("Private stream unavailable");
      async function* body() {
        try {
          while (!signal.aborted) {
            const next = await call("stream-next", { id }, pullTimeoutMs, signal);
            if (next.done) return;
            if (typeof next.chunk !== "string") throw new Error("Private stream unavailable");
            yield Buffer.from(next.chunk, "base64");
          }
          signal.throwIfAborted();
        } finally {
          signal.removeEventListener("abort", close);
          close();
        }
      }
      const requestId = result.requestId;
      return { type: result.type, body: body(),
        ...(typeof requestId === "string" && requestIdentity.test(requestId) && { requestId }) };
    } catch (error) {
      signal.removeEventListener("abort", close);
      close();
      throw error;
    }
  }
  return { call, stream };
}
