import { supabaseSyncTransport } from "../supabase-transport";
import { READ_TIMEOUT_MS, WRITE_TIMEOUT_MS, resetResumeState } from "../../fetch-timeout-budget";

const mockRpc = jest.fn();
jest.mock("../../supabase", () => ({ supabase: { rpc: (...args: unknown[]) => mockRpc(...args) } }));

beforeEach(() => { mockRpc.mockReset(); resetResumeState(); });
afterEach(() => jest.useRealTimers());

it("bounds a write even when the session wait never reaches fetch", async () => {
  jest.useFakeTimers();
  let signal: AbortSignal | undefined;
  mockRpc.mockReturnValue({ abortSignal: (value: AbortSignal) => {
    signal = value;
    return new Promise(() => {});
  } });
  const result = supabaseSyncTransport.pushBatch([]);
  const failed = expect(result).rejects.toMatchObject({ name: "TimeoutError", label: "offline:push_batch" });
  await jest.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS);
  await failed;
  expect(signal?.aborted).toBe(true);
});

it("bounds reads independently, including the pre-fetch session wait", async () => {
  jest.useFakeTimers();
  mockRpc.mockReturnValue({ abortSignal: () => new Promise(() => {}) });
  const result = supabaseSyncTransport.reserveIds(1, "movements", 10);
  const failed = expect(result).rejects.toMatchObject({ label: "offline:reserve_ids", timeoutMs: READ_TIMEOUT_MS });
  await jest.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
  await failed;
});

it("preserves successful replies and operation IDs", async () => {
  const data = [{ op_id: "stable-op", status: "noop", table: "movements", row_id: 1 }];
  mockRpc.mockReturnValue({ abortSignal: () => Promise.resolve({ data, error: null }) });
  await expect(supabaseSyncTransport.pushBatch([])).resolves.toBe(data);
  expect(mockRpc).toHaveBeenCalledWith("push_batch", { p_ops: [] });
});

it("retains backend error codes for existing rejection/compatibility handling", async () => {
  mockRpc.mockReturnValue({ abortSignal: () => Promise.resolve({ data: null, error: { code: "42501", message: "denied" } }) });
  await expect(supabaseSyncTransport.pushBatch([])).rejects.toMatchObject({ code: "42501", message: "denied" });
});
