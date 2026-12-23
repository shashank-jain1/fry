// These come back the same however often the upload is tried.
const PERMANENT = ["invalid_key", "account_suspended", "too_large", "quota_exceeded"];
const MAX_ROUNDS = 10;

/**
 * Uploads in the background. `run()` goes through what is waiting once. An upload that failed
 * stays for the next round, unless it is hopeless: then it goes to `failed` and the user is told.
 */
export function createQueue({ client, tell }) {
  let waiting = [];
  const failed = [];
  return {
    failed,
    get waiting() {
      return waiting.map((u) => u.key);
    },
    add: (key, text) => waiting.push({ key, text, rounds: 0 }),
    async run() {
      const round = waiting;
      waiting = [];
      if (!round.length) return;
      const results = await client.putAll(round.map(({ key, text }) => ({ key, text })));
      results.forEach(({ error }, i) => {
        if (!error) return;
        const upload = { ...round[i], rounds: round[i].rounds + 1 };
        if (!PERMANENT.includes(error.code) && upload.rounds < MAX_ROUNDS) return waiting.push(upload);
        failed.push(upload.key);
        tell(upload.key, error);
      });
    },
  };
}
