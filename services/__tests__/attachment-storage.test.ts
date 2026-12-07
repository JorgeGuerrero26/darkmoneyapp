import { removeStoragePaths } from "../../lib/entity-attachments";
import { uploadAttachmentImage } from "../attachment-storage";

const mockGetSession = jest.fn();
const mockRemove = jest.fn();
const mockFrom = jest.fn((_bucket: string) => ({ remove: mockRemove }));
const mockArrayBuffer = jest.fn();
const originalRequest = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");

jest.mock("../../lib/supabase", () => ({
  supabase: {
    auth: { getSession: () => mockGetSession() },
    storage: { from: (bucket: string) => mockFrom(bucket) },
  },
  supabaseUrl: "https://example.invalid",
  supabaseAnonKey: "anon-key",
}));
jest.mock("../../constants/config", () => ({ SUPABASE_STORAGE_BUCKET: "receipts" }));
jest.mock("expo-file-system", () => ({ File: jest.fn(() => ({ arrayBuffer: mockArrayBuffer })) }));

beforeEach(() => jest.clearAllMocks());
afterEach(() => {
  if (originalRequest) Object.defineProperty(globalThis, "XMLHttpRequest", originalRequest);
  else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
});

it("sends the selected image bytes and reports native upload progress", async () => {
  const bytes = new Uint8Array([4, 5, 6]).buffer;
  mockArrayBuffer.mockResolvedValue(bytes);
  mockGetSession.mockResolvedValue({ data: { session: { access_token: "session-token" } } });
  const open = jest.fn();
  const setRequestHeader = jest.fn();
  let onProgressEvent: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | undefined;
  const request = {
    status: 200,
    onload: () => {},
    open,
    setRequestHeader,
    upload: {
      addEventListener: (_event: string, listener: typeof onProgressEvent) => {
        onProgressEvent = listener;
      },
    },
    send: jest.fn(() => {
      onProgressEvent?.({ lengthComputable: true, loaded: 2, total: 3 });
      request.onload();
    }),
  };
  Object.defineProperty(globalThis, "XMLHttpRequest", {
    configurable: true,
    value: jest.fn(() => request),
  });
  const onProgress = jest.fn();
  const path = await uploadAttachmentImage(
    { uri: "file:///receipt.jpg", width: 100, height: 80, mimeType: "image/jpeg" },
    { activeWorkspaceId: 7, entityType: "movement", resolvedEntityId: 9, draftKey: "draft" },
    onProgress,
  );
  expect(path).toMatch(/\/9\/.*\.jpg$/);
  expect(open).toHaveBeenCalledWith("POST", `https://example.invalid/storage/v1/object/receipts/${path}`);
  expect(setRequestHeader).toHaveBeenCalledWith("Authorization", "Bearer session-token");
  expect(request.send).toHaveBeenCalledWith(bytes);
  expect(onProgress).toHaveBeenCalledWith(67);
});

it("propagates a failed Storage removal so the caller can keep the item", async () => {
  const failure = new Error("Could not remove the object");
  mockRemove.mockResolvedValue({ error: failure });
  await expect(removeStoragePaths(["receipts/example"])).rejects.toThrow(failure.message);
  expect(mockFrom).toHaveBeenCalledWith("receipts");
  expect(mockRemove).toHaveBeenCalledWith(["receipts/example"]);
});
