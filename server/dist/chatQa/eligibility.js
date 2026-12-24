export const DEFAULT_CHAT_ELIGIBILITY_POLICY = {
    minClientMessages: 5,
    minAgentMessages: 5,
    approvedChannels: ['WHATSAPP', 'telegram', 'm10 Instagram', 'm10 Facebook'],
};
function supportedChannel(channels, approvedChannels) {
    const approved = new Set(approvedChannels.map((channel) => channel.toLowerCase()));
    return channels.some((channel) => approved.has(channel.toLowerCase()));
}
/** Evaluates automatic sampling eligibility only; manual assignment has separate guards. */
export function evaluateEligibility(conversation, policy) {
    const reasons = [];
    if (conversation.latestRequestStatus?.toUpperCase() !== 'COMPLETED' ||
        conversation.completedAt === null ||
        conversation.hasActiveRequest) {
        reasons.push('not_completed');
    }
    if (!supportedChannel(conversation.channels, policy.approvedChannels))
        reasons.push('unsupported_channel');
    if (conversation.clientMessageCount < policy.minClientMessages ||
        conversation.agentMessageCount < policy.minAgentMessages) {
        reasons.push('below_message_threshold');
    }
    if (conversation.externalAgentIds.length > 1)
        reasons.push('multi_agent');
    if (conversation.externalAgentIds.length !== 1 ||
        conversation.mappingStatus !== 'confirmed' ||
        !conversation.mappedAgentId ||
        conversation.mappedAgentActive !== true) {
        reasons.push('unmapped_agent');
    }
    if (conversation.duplicate === true)
        reasons.push('duplicate');
    if (!conversation.sourceComplete || !/^[a-f0-9]{64}$/u.test(conversation.contentHash)) {
        reasons.push('source_incomplete');
    }
    return { eligible: reasons.length === 0, reasons };
}
