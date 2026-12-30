// Local admission control. No storage of URLs, tokens, payloads, amounts or subject IDs.
export function quota(verify, maxRequests = 20000) {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw Error("Invalid request budget");
  const counters = { accepted: 0, denied: 0, alarm: false };
  return {
    stats: () => ({ ...counters }),
    async authorize(authorization) {
      if (counters.accepted >= maxRequests) {
        counters.denied++;
        return null;
      }
      counters.accepted++;
      if (counters.accepted >= maxRequests * 0.8) counters.alarm = true;
      return verify(authorization);
    },
  };
}
