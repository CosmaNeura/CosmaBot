// One private native port per consent grant. Replies are ordered on the port.
export function openMacRawSession(runtime, expiresAt, onLost) {
  const port = runtime.connectNative('com.cosmasos.watch_raw');
  const pending = [];
  let closed = false;
  let fallback;

  function close() {
    if (closed) return;
    closed = true;
    for (const job of pending.splice(0)) job.reject(new Error('Raw custody unavailable'));
    try {
      port.postMessage({op: 'close'});
      fallback = setTimeout(() => port.disconnect(), 1000);
    } catch { port.disconnect(); }
  }

  function lost() {
    if (closed) return;
    close();
    onLost();
  }

  port.onDisconnect.addListener(() => {
    clearTimeout(fallback);
    void runtime.lastError;
    if (!closed) {
      closed = true;
      for (const job of pending.splice(0)) job.reject(new Error('Raw custody unavailable'));
      onLost();
    }
  });
  port.onMessage.addListener(reply => {
    if (closed) return;
    const job = pending.shift();
    if (job && reply?.ok === true) job.resolve(reply.data);
    else {
      job?.reject(new Error('Raw custody unavailable'));
      lost();
    }
  });
  function request(message) {
    return new Promise((resolve, reject) => {
      if (closed || pending.length >= 32) {
        lost();
        reject(new Error('Raw custody unavailable'));
        return;
      }
      pending.push({resolve, reject});
      try { port.postMessage(message); } catch { lost(); }
    });
  }
  return {
    ready: request({op: 'open', expiresAt}),
    append: (kind, data) => request({op: 'append', kind, data}),
    drain: () => request({op: 'drain'}),
    close,
  };
}
