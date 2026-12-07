import { createEvaluationContactResolver } from '../contactContext/evaluationContact.js';
/** Keep evaluation lookup fields internal to a compact admin list row. */
export function withAppealSummaryContact(db) {
    const contactFor = createEvaluationContactResolver(db, { appeal: true });
    return ({ evaluation_status, source_ref, source_metadata_json, ...item }) => ({
        ...item,
        contact: contactFor({
            id: item.evaluation_id,
            agent_id: item.agent_id,
            type: item.type,
            status: evaluation_status,
            source_ref,
            source_metadata_json,
        }),
    });
}
