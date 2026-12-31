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

it("only treats an unavailable block RPC as a legacy server", async () => {
  const reserve = () => supabaseSyncTransport.reserveIdBlocks!(7,{ accounts:2 });
  mockRpc.mockReturnValueOnce({ abortSignal: async () => ({ data:{ accounts:["4",5] },error:null }) });
  await expect(reserve()).resolves.toEqual({ accounts:[4,5] });
  expect(mockRpc).toHaveBeenCalledWith("reserve_id_blocks",{ p_workspace_id:7,p_counts:{ accounts:2 } });
  for (const code of ["PGRST202","42883","42501"]) {
    mockRpc.mockReturnValueOnce({ abortSignal: async () => ({ data:null,error:{ code } }) });
    if (code === "42501") await expect(reserve()).rejects.toMatchObject({ code });
    else await expect(reserve()).resolves.toBeNull();
  }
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

it("keeps movement versions opt-in and only falls back for missing RPCs", async () => {
  const prior = process.env.EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS;
  const read = () => supabaseSyncTransport.liveIdsSince!(7,["movements"],null);
  try {
    process.env.EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS = "0";
    await expect(read()).resolves.toBeNull();
    expect(mockRpc).not.toHaveBeenCalled();
    process.env.EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS = "1";
    const data = { ids:{ movements:[1] }, movements_unchanged:false, movement_token:"b".repeat(64) };
    mockRpc.mockReturnValueOnce({ abortSignal:async()=>({ data,error:null }) });
    await expect(read()).resolves.toEqual(data);
    expect(mockRpc).toHaveBeenCalledWith("sync_live_ids_since",{
      p_workspace_id:7,p_tables:["movements"],p_movement_token:null,
    });
    for (const code of ["PGRST202","42883","42501"]) {
      mockRpc.mockReturnValueOnce({ abortSignal:async()=>({ data:null,error:{ code } }) });
      if (code === "42501") await expect(read()).rejects.toMatchObject({ code });
      else await expect(read()).resolves.toBeNull();
    }
    mockRpc.mockReturnValueOnce({ abortSignal:async()=>({ data:{},error:null }) });
    await expect(read()).rejects.toThrow("incompleta");
  } finally {
    if (prior === undefined) delete process.env.EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS;
    else process.env.EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS = prior;
  }
});

it("uses the incremental RPC only for warm multi-table reads and handles missing functions", async () => {
  const prior = process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA;
  const next = { since:"2026-12-31T00:00:00.000Z",after_id:7 };
  const cursors = { accounts:next,movements:next,subscription_occurrences:next };
  const tables = ["movements","accounts"];
  const page = { rows:[],next,has_more:false };
  const data = { server_time:next.since,tables:{ movements:page,accounts:page } };
  const reply = (value: unknown,code?: string) => mockRpc.mockReturnValueOnce({
    abortSignal:async () => ({ data:value,error:code ? { code } : null }),
  });
  const read = () => supabaseSyncTransport.pullChanges(1,cursors,tables,1000);
  try {
    process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA = "0";
    reply(data);
    await read();
    process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA = "1";
    reply(data);
    await supabaseSyncTransport.pullChanges(1,{},tables,1000);
    reply(data);
    await supabaseSyncTransport.pullChanges(1,cursors,["movements"],1000);
    expect(mockRpc.mock.calls.map(call => call[0])).toEqual(["pull_changes","pull_changes","pull_changes"]);
    reply(data);
    await expect(read()).resolves.toBe(data);
    expect(mockRpc).toHaveBeenLastCalledWith("pull_changes_delta",{
      p_workspace_id:1,p_cursors:cursors,p_tables:tables,p_limit:1000,p_with_history:true,
    });
    for (const code of ["42883","PGRST202"]) {
      reply(null,code);
      reply(data);
      await expect(read()).resolves.toBe(data);
      expect(mockRpc.mock.calls.slice(-2).map(call => call[0])).toEqual(["pull_changes_delta","pull_changes"]);
    }
    for (const code of ["42501","08006"]) {
      reply(null,code);
      await expect(read()).rejects.toMatchObject({code});
    }
    reply({tables:{movements:page}});
    await expect(read()).rejects.toThrow("incompleta");
    reply({tables:{movements:page,accounts:{...page,rows:[{id:5,workspace_id:2}]}}});
    await expect(read()).rejects.toThrow("incompleta");
  } finally {
    if (prior === undefined) delete process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA;
    else process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA = prior;
  }
});

it("requests versioned history only when enabled and never masks network or access errors", async () => {
  const before = process.env.EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS;
  const beforeDelta = process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA;
  const next = {since:"2026-01-01T02:00:00Z",after_id:2};
  const page = {rows:[],next,has_more:false};
  const data = {server_time:next.since,tables:{accounts:page,movements:page}};
  const token = "a".repeat(64);
  const read = () => supabaseSyncTransport.pullChanges(1,{accounts:next,subscription_occurrences:next},["accounts","movements"],1000,token);
  const reply = (value: unknown,code?: string) => mockRpc.mockReturnValueOnce({
    abortSignal:async () => ({data:value,error:code ? {code} : null}),
  });
  try {
    process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA = "1";
    process.env.EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS = "0";
    expect(supabaseSyncTransport.historyVersions).toBe(false);
    reply(data);
    await read();
    expect(mockRpc.mock.calls[0][0]).toBe("pull_changes_delta");
    process.env.EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS = "1";
    expect(supabaseSyncTransport.historyVersions).toBe(true);
    reply({...data,history_unchanged:true,history_token:token});
    await expect(read()).resolves.toMatchObject({history_unchanged:true});
    expect(mockRpc).toHaveBeenLastCalledWith("pull_changes_with_history",expect.objectContaining({p_history_token:token}));
    for (const code of ["42501","08006"]) {
      reply(null,code);
      await expect(read()).rejects.toMatchObject({code});
    }
    reply(null,"PGRST202");
    reply(data);
    await read();
    expect(mockRpc.mock.calls.slice(-2).map(c=>c[0])).toEqual(["pull_changes_with_history","pull_changes_delta"]);
    reply(null,"42883");
    reply(null,"42883");
    reply(data);
    await read();
    expect(mockRpc.mock.calls.slice(-3).map(c=>c[0])).toEqual(["pull_changes_with_history","pull_changes_delta","pull_changes"]);
  } finally {
    if (before===undefined) delete process.env.EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS;
    else process.env.EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS = before;
    if (beforeDelta===undefined) delete process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA;
    else process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA = beforeDelta;
  }
});
