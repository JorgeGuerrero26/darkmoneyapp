import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useMovementAttachmentsQuery as useDetail } from "../movements";
import { useMovementAttachmentsQuery, useMovementAttachmentCountsQuery } from "../attachments";

const { create, act } = require("react-test-renderer");
const mockStorage = { list: jest.fn(), listV2: jest.fn(), createSignedUrls: jest.fn() };
let mockUser = "a";
jest.mock("../../../lib/supabase", () => ({ supabase: { storage: { from: () => mockStorage } } }));
jest.mock("../../../lib/auth-context", () => ({
  useAuth: () => ({ profile: { id: mockUser }, session: { user: { id: mockUser } } }),
}));
jest.mock("../../../lib/offline/instance", () => ({ offlineRuntime: {} }));
jest.mock("../../../lib/offline/react", () => ({ useOfflineLocalReady: () => false }));
jest.mock("../../../lib/query-client", () => ({ STALE: { short: 30000 } }));

let client: QueryClient;
let tree: ReturnType<typeof create>;
let detail: ReturnType<typeof useDetail>;
let counts: ReturnType<typeof useMovementAttachmentCountsQuery>;
function Harness({ ws, id, showCounts }: { ws: number; id: number; showCounts: boolean }) {
  detail = useDetail(ws, id);
  useMovementAttachmentsQuery(ws, id);
  counts = useMovementAttachmentCountsQuery(ws, [id], showCounts);
  return null;
}
async function mount(ws = 1, id = 5, showCounts = false) {
  await act(async () => {
    const root = <QueryClientProvider client={client}><Harness ws={ws} id={id} showCounts={showCounts} /></QueryClientProvider>;
    if (tree) tree.update(root);
    else tree = create(root);
  });
}
const file = { name: "a.jpg", metadata: { size: 25, mimetype: "image/jpeg" } };
const success = { data: [file], error: null };
const failure = { data: null, error: { statusCode: "544", message: "database_timeout" } };
const page = (key: string, nextCursor?: string) => ({
  data: { objects: [{ key }], hasNext: !!nextCursor, nextCursor }, error: null,
});
const settle = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });

beforeEach(() => {
  jest.resetAllMocks();
  mockUser = "a";
  client = new QueryClient({ defaultOptions: { queries: {
    gcTime: Infinity, placeholderData: (previous: unknown) => previous,
  } } });
  mockStorage.list.mockResolvedValue(success);
  mockStorage.createSignedUrls.mockResolvedValue({ data: [{ signedUrl: "local://receipt" }], error: null });
});
afterEach(async () => {
  await act(async () => { tree?.unmount(); });
  tree = null;
  client.clear();
});

it("dos consumidores comparten listado y firma solo dentro del mismo usuario, espacio y carpeta", async () => {
  await mount();
  await settle();
  expect(detail.data?.[0]).toMatchObject({ filePath: "1/movement/5/a.jpg", sizeBytes: 25 });
  expect(mockStorage.list).toHaveBeenCalledTimes(1);
  expect(mockStorage.createSignedUrls).toHaveBeenCalledTimes(1);
  await mount(2, 5);
  await mount(2, 6);
  expect(mockStorage.list).toHaveBeenCalledTimes(3);
  await settle();
  mockStorage.list.mockImplementationOnce(() => new Promise(() => undefined));
  mockUser = "b";
  await mount(2, 6);
  expect(detail.data).toBeUndefined();
  expect(mockStorage.list).toHaveBeenCalledTimes(4);
});

it("un 544 persistente permite un solo reintento y se recupera al pedirlo de nuevo", async () => {
  mockStorage.list.mockResolvedValue(failure);
  await mount();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1650)); });
  expect(mockStorage.list).toHaveBeenCalledTimes(2);
  expect(detail.isError).toBe(true);
  expect(detail.data).toBeUndefined();
  mockStorage.list.mockResolvedValue(success);
  await act(async () => { await detail.refetch(); });
  await settle();
  expect(detail.data).toHaveLength(1);
});

it("no reintenta permisos ni presenta una firma incompleta como una carpeta vacía", async () => {
  mockStorage.list.mockResolvedValueOnce({ data: null, error: { status: 403 } });
  await mount();
  await settle();
  expect(detail.isError).toBe(true);
  expect(mockStorage.list).toHaveBeenCalledTimes(1);
  mockStorage.createSignedUrls.mockResolvedValueOnce({ data: [{}], error: null });
  await act(async () => { expect((await detail.refetch()).isError).toBe(true); });
  mockStorage.list.mockResolvedValueOnce({ data: [], error: null });
  await act(async () => { expect((await detail.refetch()).data).toEqual([]); });
});

it("deduplica páginas y conserva el último conteo completo ante un cursor repetido o 544", async () => {
  mockStorage.listV2.mockResolvedValueOnce(page("1/movement/5/a.jpg","next"))
    .mockResolvedValueOnce(page("receipts/1/movement/5/a.jpg"));
  await mount(1,5,true);
  await settle();
  expect(counts.data).toEqual({5:1});
  await mount(1,6,true);
  expect(mockStorage.listV2).toHaveBeenCalledTimes(2);
  mockStorage.listV2.mockResolvedValue(page("1/movement/6/b.jpg","loop"));
  await act(async () => {
    const result = await counts.refetch();
    expect(result.isError).toBe(true);
    expect(result.data).toEqual({5:1});
  });
  mockStorage.listV2.mockResolvedValue(failure);
  await act(async () => {
    const result = await counts.refetch();
    expect(result.isError).toBe(true);
    expect(result.data).toEqual({5:1});
  });
  expect(mockStorage.listV2).toHaveBeenCalledTimes(5);
});

it("no solicita archivos hasta que se resuelve el usuario", async () => {
  mockUser = "";
  await mount(1,5,true);
  expect(mockStorage.list).not.toHaveBeenCalled();
  expect(mockStorage.listV2).not.toHaveBeenCalled();
});
