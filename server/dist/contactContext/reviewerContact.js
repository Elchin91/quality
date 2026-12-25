export function phoneDigits(value, lastFour) {
    if (typeof value !== 'string' || value.length > 64)
        return null;
    const digits = /^\+?(\d{7,15})$/u.exec(value.trim().replace(/[ ().-]/gu, ''))?.[1];
    if (!digits || (lastFour && (typeof lastFour !== 'string' || !digits.endsWith(lastFour))))
        return null;
    return digits;
}
function telegram(value) {
    return typeof value === 'string' && /^\d{1,20}$/u.test(value)
        ? { kind: 'telegram', value }
        : null;
}
/** A WhatsApp channel may carry a phone. Other providers use their own identifiers. */
export function channelContact(value, channels) {
    if (channels.length !== 1 || typeof channels[0] !== 'string')
        return null;
    const provider = channels[0].toUpperCase();
    if (provider === 'TELEGRAM')
        return telegram(value);
    if (provider !== 'WHATSAPP')
        return null;
    const digits = phoneDigits(value, null);
    return digits ? { kind: 'phone', value: digits } : null;
}
function columns(db, table) {
    return new Set(db.pragma(`table_info(${table})`).map((c) => c.name));
}
const registered = new WeakSet();
/** Use the same expression for the call list, its number filter, and the task detail. */
export function reviewerCallNumberSql(db) {
    if (!columns(db, 'qa_contact_context').has('contact_kind'))
        return 'records.caller_number';
    if (!registered.has(db)) {
        db.function('qa_review_phone', { deterministic: true, directOnly: true }, phoneDigits);
        registered.add(db);
    }
    const suffix = columns(db, 'call_source_records').has('caller_last_four')
        ? 'records.caller_last_four'
        : 'NULL';
    return `COALESCE(NULLIF(records.caller_number,''),(
    SELECT qa_review_phone(ctx.contact,${suffix}) FROM qa_contact_context ctx
    WHERE ctx.channel='call' AND ctx.source_id=records.id AND ctx.contact_kind='phone'
  ))`;
}
/** Internal projections. Never serialize conversation keys or unvalidated contact data. */
export function chatContactColumns(db) {
    const fields = columns(db, 'source_interactions');
    const selected = ['customer_contact', 'conversation_id', 'source_system'].map((field) => fields.has(field) ? `si.${field}` : `NULL AS ${field}`);
    if (fields.has('conversation_id') && columns(db, 'chat_qa_rated_requests').has('channel_id')) {
        selected.push(`(SELECT rated.channel_id FROM chat_qa_rated_requests rated
      WHERE rated.interaction_id=si.id AND si.conversation_id='rated:'||si.id) AS rated_channel_id`);
    }
    if (columns(db, 'qa_contact_context').has('contact_kind')) {
        selected.push(...['contact', 'contact_kind'].map((field) => `(SELECT ctx.${field} FROM qa_contact_context ctx
        WHERE ctx.channel='chat' AND ctx.source_id=si.id) AS cached_${field}`));
    }
    return selected.join(',');
}
export function reviewerChatContact(row) {
    let channels = [];
    try {
        channels = JSON.parse(String(row.channels_json));
    }
    catch {
        return null;
    }
    if (!Array.isArray(channels))
        return null;
    const known = channelContact(row.rated_channel_id, channels) ??
        channelContact(row.customer_contact, channels);
    if (known)
        return known;
    if (row.cached_contact_kind === 'phone') {
        const digits = phoneDigits(row.cached_contact, null);
        if (digits)
            return { kind: 'phone', value: digits };
    }
    if (row.cached_contact_kind === 'telegram')
        return telegram(row.cached_contact);
    // Older MySQL syncs stored the WhatsApp channel key, but left customer_contact empty.
    // Do not infer a phone from short internal conversation IDs or synthetic keys.
    if (row.source_system === 'm10' &&
        typeof row.conversation_id === 'string' &&
        /^\+?\d{11,15}$/u.test(row.conversation_id)) {
        const legacy = channelContact(row.conversation_id, channels);
        if (legacy?.kind === 'phone')
            return legacy;
    }
    return null;
}
