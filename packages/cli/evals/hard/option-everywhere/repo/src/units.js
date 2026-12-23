const FACTOR = { "": 1, kb: 1024, mb: 1024 * 1024 };

/** Bytes for 1000, "1000", "200kb" or "5 MB". undefined for anything else. */
export function parseSize(value) {
  const m = /^(\d+(?:\.\d+)?)\s*(kb|mb|)$/i.exec(String(value).trim());
  return m ? Math.floor(Number(m[1]) * FACTOR[m[2].toLowerCase()]) : undefined;
}
