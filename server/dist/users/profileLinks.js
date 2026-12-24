import { normalizeRosterName } from '../qaAutomation/types.js';
export function hasProfileLinksTable(db) {
    return Boolean(db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_profile_links'")
        .get());
}
/** Retain immutable evidence and its original foreign keys. Only an explicit verification creates a link. */
export function createProfileLinksSchema(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_profile_links (
    alias_agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    canonical_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    verified_at_ms INTEGER NOT NULL CHECK(verified_at_ms>=0),
    confirmation_hash TEXT NOT NULL CHECK(length(confirmation_hash)=64 AND confirmation_hash NOT GLOB '*[^a-f0-9]*'),
    CHECK(alias_agent_id<>canonical_agent_id)
  );
  CREATE INDEX IF NOT EXISTS idx_agent_profile_links_canonical ON agent_profile_links(canonical_agent_id);
  CREATE TRIGGER IF NOT EXISTS agent_profile_links_no_chain BEFORE INSERT ON agent_profile_links
    WHEN EXISTS(SELECT 1 FROM agent_profile_links
      WHERE canonical_agent_id=NEW.alias_agent_id OR alias_agent_id=NEW.canonical_agent_id)
    BEGIN SELECT RAISE(ABORT,'invalid_profile_link_chain'); END;
  CREATE TRIGGER IF NOT EXISTS agent_profile_links_no_retarget BEFORE UPDATE ON agent_profile_links
    BEGIN SELECT RAISE(ABORT,'verified_profile_link_is_immutable'); END;`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name='agent_id'").get())
        return;
    db.exec(`CREATE TRIGGER IF NOT EXISTS agent_profile_links_no_login BEFORE INSERT ON agent_profile_links
    WHEN EXISTS(SELECT 1 FROM users WHERE agent_id=NEW.alias_agent_id)
    BEGIN SELECT RAISE(ABORT,'profile_already_has_login'); END;
  CREATE TRIGGER IF NOT EXISTS users_no_alias_insert BEFORE INSERT ON users
    WHEN EXISTS(SELECT 1 FROM agent_profile_links WHERE alias_agent_id=NEW.agent_id)
    BEGIN SELECT RAISE(ABORT,'historical_profile_is_linked'); END;
  CREATE TRIGGER IF NOT EXISTS users_no_alias_update BEFORE UPDATE OF agent_id ON users
    WHEN EXISTS(SELECT 1 FROM agent_profile_links WHERE alias_agent_id=NEW.agent_id)
    BEGIN SELECT RAISE(ABORT,'historical_profile_is_linked'); END;`);
}
export function profileLinkMap(db) {
    if (!hasProfileLinksTable(db))
        return new Map();
    const rows = db
        .prepare('SELECT alias_agent_id,canonical_agent_id FROM agent_profile_links ORDER BY alias_agent_id')
        .all();
    return new Map(rows.map((r) => [r.alias_agent_id, r.canonical_agent_id]));
}
export function canonicalAgentId(db, id) {
    if (!hasProfileLinksTable(db))
        return id;
    return (db
        .prepare('SELECT canonical_agent_id FROM agent_profile_links WHERE alias_agent_id=?')
        .pluck()
        .get(id) ?? id);
}
export function relatedAgentIds(db, id) {
    return expandAgentIds(db, [id]);
}
export function expandAgentIds(db, ids) {
    if (!ids.length)
        return [];
    const links = profileLinkMap(db);
    const canonical = new Set(ids.map((id) => links.get(id) ?? id));
    return [...canonical, ...[...links].filter(([, c]) => canonical.has(c)).map(([a]) => a)];
}
/** Only use static column references. Does not interpolate runtime IDs. */
export function canonicalAgentSql(db, field) {
    if (!/^(?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*$/.test(field))
        throw new Error('invalid_profile_column');
    if (!hasProfileLinksTable(db))
        return field;
    return `COALESCE((SELECT lp.canonical_agent_id FROM agent_profile_links lp WHERE lp.alias_agent_id=${field}),${field})`;
}
/** Roster uses exact names, including administrator-verified variants for the same person. */
export function assignableAgents(db) {
    const links = profileLinkMap(db);
    const rows = db.prepare('SELECT id,name FROM agents').all();
    if (!links.size)
        return rows;
    const seen = new Set();
    const result = [];
    for (const row of rows) {
        const id = links.get(row.id) ?? row.id;
        const key = JSON.stringify([id, normalizeRosterName(row.name)]);
        if (seen.has(key))
            continue;
        seen.add(key);
        result.push({ id, name: row.name });
    }
    return result;
}
/** Potential collision only. A name key must never authorize linking or grant access. */
export function possibleNameKey(name) {
    return name
        .normalize('NFKD')
        .toLowerCase()
        .replace(/\p{M}/gu, '')
        .replace(/[ı]/gu, 'i')
        .replace(/ə/gu, 'e')
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
        .sort()
        .join(' ');
}
export function possibleProfileCollision(db, name, excludeId) {
    const key = possibleNameKey(name);
    return (!!key && assignableAgents(db).some((p) => p.id !== excludeId && possibleNameKey(p.name) === key));
}
