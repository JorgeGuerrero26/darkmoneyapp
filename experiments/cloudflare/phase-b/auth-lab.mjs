import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { SignJWT, jwtVerify } from "jose";

const secret = () => randomBytes(32).toString("hex");
const postgres = "postgres:16-alpine";
const gotrue = "supabase/gotrue:v2.200.0";
const mailpit = "axllent/mailpit:v1.27.8";

function docker(args, env = {}) {
  return execFileSync("docker", args, { env: { ...process.env, ...env }, timeout: 120000,
    encoding: "utf8", stdio: ["ignore","pipe","pipe"], windowsHide: true }).trim();
}
async function ready(name, probe) {
  for (let n = 0; n < 90; n++) {
    try { if (await probe()) return; } catch { /* container still starting */ }
    await sleep(250);
  }
  throw Error("Local service unavailable: " + name);
}

export async function authLab(t) {
  const network = "dm-lab-" + secret().slice(0,12);
  const owned = [];
  docker(["network","create","--internal",network]);
  t.after(() => {
    try { for (const id of owned.reverse()) docker(["rm","-fv",id]); }
    finally { docker(["network","rm",network]); }
  });
  function run(alias, image, env, port, options = []) {
    // No published ports. Only the disposable probe can reach the private services.
    const id = docker(["run","-d","--name",network + "-" + alias,"--network",network,"--network-alias",alias,
      "--log-driver","none", ...options, ...Object.keys(env).flatMap(key => ["-e",key]), image],env);
    owned.push(id);
    return port ? "http://" + alias + ":" + port : id;
  }
  const probe = run("probe","curlimages/curl:8.16.0",{},0,["--entrypoint","/bin/cat","-i"]);
  async function fetch(url, options = {}) {
    const input = ["url = " + JSON.stringify(url),
      "request = " + (options.method ?? "GET"),
      ...Object.entries(options.headers ?? {}).map(([k,v]) => "header = " + JSON.stringify(k + ": " + v)),
      ...(options.body ? ["data = " + JSON.stringify(options.body)] : [])].join("\n");
    const raw = execFileSync("docker",["exec","-i",probe,"curl","--max-time","4","-siK","-"],
      { input, encoding:"utf8", stdio:["pipe","pipe","pipe"], windowsHide:true });
    const i = raw.indexOf("\r\n\r\n");
    const [statusLine,...headers] = raw.slice(0,i).split("\r\n");
    const status = Number(statusLine.split(" ")[1]);
    return new Response(status === 204 ? null : raw.slice(i+4),{ status,
      headers: headers.map(h => [h.slice(0,h.indexOf(":")),h.slice(h.indexOf(":")+1).trim()]) });
  }
  const password = secret(), key = secret();
  const db = run("pg",postgres,{ POSTGRES_PASSWORD: password },0,["--tmpfs","/var/lib/postgresql/data"]);
  const sql = q => docker(["exec",db,"psql","-XAt","-v","ON_ERROR_STOP=1","-U","postgres","-c",q]);
  await ready("postgres", () => docker(["exec",db,"pg_isready","-h","127.0.0.1"]).includes("accepting"));
  sql("CREATE SCHEMA auth; ALTER ROLE postgres SET search_path TO auth, public;");
  const mail = run("mail",mailpit,{},8025);
  const issuer = "http://auth:9999";
  const api = run("auth",gotrue,{
    GOTRUE_API_HOST: "0.0.0.0", GOTRUE_API_PORT: "9999", API_EXTERNAL_URL: issuer,
    GOTRUE_SITE_URL: "http://localhost:54321", GOTRUE_DB_DRIVER: "postgres",
    GOTRUE_DB_DATABASE_URL: "postgres://postgres:" + password + "@pg:5432/postgres?sslmode=disable",
    GOTRUE_JWT_SECRET: key, GOTRUE_JWT_ISSUER: issuer, GOTRUE_JWT_EXP: "8", GOTRUE_JWT_AUD: "authenticated",
    GOTRUE_JWT_ADMIN_ROLES: "service_role", GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
    GOTRUE_EXTERNAL_EMAIL_ENABLED: "true", GOTRUE_MAILER_AUTOCONFIRM: "false", GOTRUE_SMTP_HOST: "mail",
    GOTRUE_SMTP_PORT: "1025", GOTRUE_SMTP_ADMIN_EMAIL: "lab@example.invalid", GOTRUE_SMTP_MAX_FREQUENCY: "1s",
    GOTRUE_MAILER_URLPATHS_CONFIRMATION: "/verify", GOTRUE_MAILER_URLPATHS_RECOVERY: "/verify",
  },9999);
  await ready("GoTrue",async () => (await fetch(api + "/health")).ok);
  const used = new Set();
  async function link(type) {
    let confirmation;
    await ready("Mailpit", async () => {
      const { messages } = await (await fetch(mail + "/api/v1/messages")).json();
      for (const { ID } of messages) {
        if (used.has(ID)) continue;
        const { HTML } = await (await fetch(mail + "/api/v1/message/" + ID)).json();
        const href = HTML.match(/href="([^"]+\/verify\?[^"]+)"/)?.[1];
        if (!href) continue;
        const url = new URL(href.replaceAll("&amp;","&"));
        if (url.origin !== issuer || url.searchParams.get("type") !== type) continue;
        used.add(ID);
        // Never follow an email redirect or send a password or token to a third party.
        const r = await fetch(api + url.pathname + url.search,{ redirect:"manual" });
        const target = new URL(r.headers.get("location"));
        if (target.origin !== "http://localhost:54321") throw Error("Unexpected destination");
        confirmation = Object.fromEntries(new URLSearchParams(target.hash.slice(1)));
        return Boolean(confirmation.access_token);
      }
    });
    return confirmation;
  }
  const bytes = new TextEncoder().encode(key);
  const admin = await new SignJWT({ role: "service_role" }).setProtectedHeader({ alg:"HS256" })
    .setIssuer(issuer).setIssuedAt().setExpirationTime("3m").sign(bytes);
  const verify = async header => {
    try {
      const { payload } = await jwtVerify(header.slice(7),bytes,{ issuer, audience:"authenticated", algorithms:["HS256"] });
      if (!payload.exp || !payload.session_id || payload.role !== "authenticated") return null;
      const r = await fetch(api + "/user", { headers: { authorization: header }, signal: AbortSignal.timeout(2000) });
      return r.ok && (await r.json()).id === payload.sub ? payload.sub : null;
    } catch { return null; }
  };
  // Run this control on the same disposable PostgreSQL 16 as Auth, outside the auth schema.
  const accounts = JSON.parse(sql(`SELECT json_agg(q) FROM (
    SELECT i AS id, 1 AS workspace_id, 'fixture' AS name, 2.30::numeric(18,2) AS opening_balance
    FROM generate_series(1,501) i ORDER BY i DESC
  ) q`));
  return { api, admin, verify, link, fetch, accounts };
}
