// Prueba local de lectura incremental. El simulador proporciona la identidad y una D1 efímera.
const reply = (body, status = 200) => Response.json(body, {
  status, headers: { "Cache-Control": "private, no-store" },
});

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/pull_changes") return reply(null, 404);
    if (request.method !== "POST") return reply(null, 405);
    if (!env.LOCAL_IDENTITY) return reply(null, 503);
    const auth = await env.LOCAL_IDENTITY.fetch("https://identity.invalid/session", {
      headers: { Authorization: request.headers.get("Authorization") ?? "" },
    });
    if (!auth.ok) return reply(null, 401);
    const { userId } = await auth.json();
    if (typeof userId !== "string" || !userId) return reply(null, 401);

    const body = await request.json().catch(() => null);
    const workspace = body?.p_workspace_id;
    const limit = body?.p_limit ?? 1000;
    const cursor = body?.p_cursors?.movements;
    const since = cursor?.since ?? null;
    const after = cursor?.after_id ?? 0;
    if (
      !Number.isSafeInteger(workspace) || workspace <= 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
      !Array.isArray(body?.p_tables) || body.p_tables.length !== 1 || body.p_tables[0] !== "movements" ||
      !Number.isSafeInteger(after) || after < 0 ||
      (since !== null && (typeof since !== "string" || !Number.isFinite(Date.parse(since)) ||
        new Date(since).toISOString() !== since))
    ) return reply(null, 400);

    // Una sola sentencia comprueba la membresía y recupera la página. El LEFT JOIN distingue un
    // espacio autorizado sin novedades de una membresía inexistente o revocada.
    const now = Date.now();
    const { results } = await env.DB.prepare(`
      SELECT m.id, m.workspace_id, m.updated_at, m.source_cents
      FROM workspace_members AS member
      LEFT JOIN movements AS m ON m.workspace_id = member.workspace_id
        AND (m.updated_at, m.id) > (?, ?)
      WHERE member.workspace_id = ? AND member.user_id = ?
      ORDER BY m.updated_at, m.id
      LIMIT ?
    `).bind(since ?? "", after, workspace, userId, limit + 1).all();
    if (results.length === 0) return reply(null, 403);

    const more = results.length > limit;
    const rows = results[0].id === null ? [] : results.slice(0, limit).map(({ source_cents, ...row }) => ({
      ...row, source_amount: source_cents / 100,
    }));
    const last = rows.at(-1);
    const overlap = new Date(now - 120_000).toISOString();
    const next = { since: last?.updated_at ?? since, after_id: last?.id ?? after };
    if (!more && (!next.since || next.since < overlap)) {
      next.since = overlap;
      next.after_id = 0;
    }
    return reply({
      server_time: new Date(now).toISOString(),
      tables: { movements: { rows, has_more: more, next } },
    });
  },
};
