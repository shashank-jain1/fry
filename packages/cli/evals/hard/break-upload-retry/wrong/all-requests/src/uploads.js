import { randomUUID } from "node:crypto";
import { openFile } from "./files.js";

const PART_SIZE = 8 * 1024 * 1024;

/**
 * Upload a file in parts, and give its address. When it fails, what was sent is removed again.
 * See docs/storage.md.
 */
export async function uploadFile(client, base, path, { name, partSize = PART_SIZE, onProgress = () => {} }) {
  const file = await openFile(path);
  const { id } = await client.json("POST", `${base}/uploads`, { name, size: file.size }, { headers: { "idempotency-key": randomUUID() }, repeatable: true });
  const upload = `${base}/uploads/${id}`;
  try {
    const parts = Math.max(1, Math.ceil(file.size / partSize));
    for (let n = 1; n <= parts; n++) {
      const start = (n - 1) * partSize;
      const end = Math.min(start + partSize, file.size);
      await client.request("PUT", `${upload}/parts/${n}`, {
        headers: { "content-type": "application/octet-stream" },
        body: () => file.read(start, end),
        repeatable: true,
      });
      onProgress(end, file.size);
    }
    const { url } = await client.json("POST", `${upload}/complete`, { parts }, { repeatable: true });
    return url;
  } catch (error) {
    await client.request("DELETE", upload, { repeatable: true }).catch(() => {});
    throw error;
  }
}
