import { privateQueryLog } from "../private-query-log";

it.each(["entity-attachments", "movement-attachments", "entity-attachment-counts", "dashboard-analytics", "persist-dashboard-analytics"])(
  "limita la telemetría de %s a la operación y el error técnico", (name) => {
    const key = [name, "espacio", 53, "usuario"];
    const error = { statusCode: "544", code: "database_timeout", message: "path?token=privado" };
    expect(privateQueryLog(key, error)).toEqual({ key: [name], message: name + " 544 database_timeout" });
    expect(privateQueryLog(key, { code: "privado", status: "403 /privado" })).toEqual({ key: [name], message: name });
    expect(privateQueryLog(key, new Error("privado"))).toEqual({ key: [name], message: name });
  },
);

it("no cambia las demás operaciones", () => {
  expect(privateQueryLog(undefined, null)).toBeNull();
  expect(privateQueryLog(["otra"], { status: 500 })).toBeNull();
});
