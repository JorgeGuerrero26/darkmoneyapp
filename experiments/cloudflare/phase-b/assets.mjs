import { randomUUID } from "node:crypto";
import { id, uuid, writable } from "../access.mjs";

// The adapter holds the two local bindings. Clients cannot select arbitrary bucket keys.
export async function assets(lab, identity, time = Date.now) {
  const receipts = await lab.bucket("RECEIPTS"), avatars = await lab.bucket("AVATARS");
  const links = new Map();
  async function authorize(token, scope, write) {
    if (!id(scope.ws) || !id(scope.id)) throw Error("invalid");
    const user = await identity(token);
    if (!uuid(user?.uid)) throw Error("denied");
    const membership = await lab.db.prepare("SELECT role FROM workspace_members WHERE workspace_id=? AND user_id=?")
      .bind(scope.ws,user.uid).first();
    if (!membership || (write && !writable(membership.role))) throw Error("denied");
    return user.uid;
  }
  const key = ({ws,id}) => ws + "/" + id;
  const put = (bucket, path, data, mime) => {
    if (!(data instanceof Uint8Array) || !data.length || data.length > 1048576) throw Error("size");
    return bucket.put(path,data,{ httpMetadata:{ contentType:mime } });
  };
  return {
    async putReceipt(token,scope,data) {
      await authorize(token,scope,true);
      return put(receipts,key(scope),data,"application/pdf");
    },
    async issue(token,scope) {
      const uid = await authorize(token,scope,false);
      const object = await receipts.head(key(scope));
      if (!object) throw Error("missing");
      const code = randomUUID();
      links.set(code,{ uid, scope:{...scope}, until:time()+60000, version:object.version });
      return code;
    },
    async read(token,code) {
      const grant = links.get(code);
      if (!grant || grant.until <= time()) throw Error("expired");
      if (await authorize(token,grant.scope,false) !== grant.uid) throw Error("denied");
      const object = await receipts.get(key(grant.scope));
      if (!object || object.version !== grant.version) throw Error("missing");
      return object;
    },
    async deleteReceipt(token,scope) {
      await authorize(token,scope,true);
      await receipts.delete(key(scope));
    },
    async putAvatar(token,owner,data) {
      const { uid, pro } = await identity(token) ?? {};
      if (!uuid(uid) || uid !== owner || !pro) throw Error("denied");
      return put(avatars,uid,data,"image/png");
    },
    async avatar(uid) { if (!uuid(uid)) throw Error("invalid"); return avatars.get(uid); },
    async deleteAvatar(token,owner) {
      const { uid } = await identity(token) ?? {};
      if (!uuid(uid) || uid !== owner) throw Error("denied");
      return avatars.delete(uid);
    },
  };
}
