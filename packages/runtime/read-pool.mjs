// Pass the slot directly to the oldest waiter, including after a rejected read.
export function createReadPool(max) {
  const waiting = [];
  let active = 0;
  return async (signal, read) => {
    if (active >= max) await new Promise(resolve => waiting.push(resolve));
    else active++;
    try {
      signal?.throwIfAborted();
      return await read();
    } finally {
      if (waiting.length) waiting.shift()();
      else active--;
    }
  };
}
