import { open, stat } from "node:fs/promises";

/** A file on the disk, to be read in pieces: its size, and the bytes from `start` up to `end`. */
export async function openFile(path) {
  const { size } = await stat(path);
  return {
    size,
    async *read(start, end) {
      const handle = await open(path);
      try {
        for (let at = start; at < end; ) {
          const { bytesRead, buffer } = await handle.read(Buffer.alloc(Math.min(64 * 1024, end - at)), 0, undefined, at);
          if (bytesRead === 0) throw new Error(`${path} became shorter while it was read`);
          yield buffer.subarray(0, bytesRead);
          at += bytesRead;
        }
      } finally {
        await handle.close();
      }
    },
  };
}
