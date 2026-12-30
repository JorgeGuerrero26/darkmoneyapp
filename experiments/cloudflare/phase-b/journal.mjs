// One writer per disposable database. The key never goes into the journal.
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import { protect, recover } from "./transfer.mjs";

export function openJournal(path,key,owner,{ initialize = false } = {}) {
  if ((statSync(path).size === 0) !== initialize) throw Error("journal state");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS records(seq INTEGER PRIMARY KEY, sealed BLOB NOT NULL)`);
  function read() {
    return db.prepare("SELECT seq,sealed FROM records ORDER BY seq").all().map(({seq,sealed},index) => {
      const entry = recover(Buffer.from(sealed),key);
      if (seq !== index+1 || entry.seq !== seq || entry.owner !== owner) throw Error("journal mismatch");
      return entry;
    });
  }
  function append(kind,data) {
    const { seq } = db.prepare("SELECT coalesce(max(seq),0)+1 seq FROM records").get();
    const sealed = protect({ seq,owner,kind,data },key);
    db.prepare("INSERT INTO records VALUES(?,?)").run(seq,sealed);
  }
  if (!initialize && !db.prepare("SELECT 1 FROM records LIMIT 1").get()) {
    db.close();
    throw Error("missing history");
  }
  return { read,append,close:() => db.close() };
}
