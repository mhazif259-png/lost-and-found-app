'use strict';

function item(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    category: row.category,
    brand: row.brand,
    color: row.color,
    description: row.description,
    location: row.location_text,
    lat: row.lat == null ? null : Number(row.lat),
    lng: row.lng == null ? null : Number(row.lng),
    occurredAt: row.occurred_at,
    storageLocation: row.storage_location,
    status: row.status,
    isSample: row.is_sample,
    reporterId: row.reporter_id,
    reporterName: row.reporter_name || null,
    orgId: row.org_id,
    orgName: row.org_name || null,
    verificationQuestion: row.verification_question || null,
    hasVerificationAnswer: Boolean(row.verification_answer_hash),
    viewCount: row.view_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    image: row.image_id ? {
      id: row.image_id,
      url: `/api/images/${row.image_id}`,
      width: row.image_width,
      height: row.image_height
    } : null
  };
}

function claim(row) {
  if (!row) return null;
  return {
    id: row.id,
    itemId: row.item_id,
    claimantId: row.claimant_id,
    claimantName: row.claimant_name || null,
    answerMatched: row.answer_matched,
    evidence: row.evidence,
    status: row.status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    decisionNote: row.decision_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    item: row.item_name ? {
      id: row.item_id,
      name: row.item_name,
      kind: row.item_kind,
      status: row.item_status,
      imageId: row.item_image_id || null
    } : undefined,
    handover: row.handover_id ? {
      id: row.handover_id,
      scheduledAt: row.handover_scheduled_at,
      location: row.handover_location,
      completedAt: row.handover_completed_at
    } : undefined
  };
}

function notification(row) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    link: row.link,
    data: row.data,
    readAt: row.read_at,
    createdAt: row.created_at
  };
}

function message(row) {
  return {
    id: row.id,
    claimId: row.claim_id,
    senderId: row.sender_id,
    senderName: row.sender_name || null,
    body: row.body,
    createdAt: row.created_at
  };
}

module.exports = { item, claim, notification, message };
