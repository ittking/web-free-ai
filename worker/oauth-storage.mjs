// All lookups and mutations are synchronous within one Durable Object request.
export function oauthStorage(sql, operation, input) {
  sql.exec(`CREATE TABLE IF NOT EXISTS oauth (
    key TEXT PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL, grant_id TEXT, expires INTEGER NOT NULL
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth(expires)");
  sql.exec("CREATE INDEX IF NOT EXISTS oauth_grant ON oauth(grant_id)");
  const now = Date.now();
  const get = (key, kind) => {
    const [row] = sql.exec("SELECT value, grant_id FROM oauth WHERE key = ? AND kind = ? AND expires > ?", key, kind, now);
    return row && { ...JSON.parse(row.value), grantId: row.grant_id };
  };
  const put = (record) => {
    sql.exec("INSERT INTO oauth VALUES (?, ?, ?, ?, ?)",
      record.key, record.kind, JSON.stringify(record.value), record.grantId ?? null, now + record.ttl * 1000);
  };
  switch (operation) {
    case "get":
      return get(input.key, input.kind) ?? null;
    case "store":
      sql.exec("DELETE FROM oauth WHERE expires <= ?", now);
      if (input.kind === "client_pending") {
        // Keep unauthenticated dynamic registration bounded per deployment.
        const { count } = sql.exec("SELECT count(*) AS count FROM oauth WHERE kind = 'client_pending'").one();
        if (count >= 1024) return false;
      }
      put(input);
      return true;
    case "approve": {
      const client = get(input.clientKey, "client_pending") ?? get(input.clientKey, "client");
      if (!client) return false;
      sql.exec("UPDATE oauth SET kind = 'client', expires = ? WHERE key = ?", now + input.clientTTL * 1000, input.clientKey);
      put(input.code);
      return true;
    }
    case "exchange": {
      const { key, kind, clientId, redirect, challenge, access, refresh } = input;
      const source = get(key, kind);
      if (!source || source.clientId !== clientId) return false;
      if (kind === "code" && (source.redirect !== redirect || source.challenge !== challenge)) return false;
      if (kind === "code") {
        sql.exec("DELETE FROM oauth WHERE key = ?", key);
        put(refresh);
      } else {
        sql.exec("UPDATE oauth SET expires = ? WHERE key = ?", now + refresh.ttl * 1000, key);
      }
      put({ ...access, grantId: kind === "code" ? refresh.grantId : source.grantId });
      sql.exec("DELETE FROM oauth WHERE expires <= ?", now);
      return true;
    }
    case "revoke": {
      const source = get(input.key, "refresh") ?? get(input.key, "access");
      if (source?.clientId === input.clientId) sql.exec("DELETE FROM oauth WHERE grant_id = ?", source.grantId);
      return true;
    }
    default:
      throw new Error("Unknown OAuth storage operation");
  }
}
