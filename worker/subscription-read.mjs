// Shared read-only subscription queries. Callers own Auth semantics, runtime
// computation, presentation and every write. Single-row reads return a row or
// null; multi-row reads return the rows themselves.

// The runtime ranks configurations and checks whether outputs are enabled.
const runtimeProjection=`id,owner_sub AS ownerSub,requested_enabled AS requestedEnabled,priority,
  email_mode AS emailMode,created_at AS createdAt,deleted_at AS deletedAt,
  rss_revoked_at IS NOT NULL AS rssRevoked,deleted_at IS NOT NULL AS deleted`;

// The owner-facing view also needs the name, version and sealed RSS credential.
const presentedProjection=`${runtimeProjection},name,activated_at AS activatedAt,
  rss_token_generation AS rssTokenGeneration,rss_token_ciphertext AS rssTokenCiphertext,config_version AS configVersion`;

export async function readSubscriptionRequest(db,ownerSub,requestId){
  return db.prepare(`SELECT r.command_hash AS commandHash,r.subscription_id AS subscriptionId,s.*
    FROM subscription_requests r JOIN (SELECT ${presentedProjection} FROM subscriptions) s ON s.id=r.subscription_id
    WHERE r.owner_sub=? AND r.request_id=?`).bind(ownerSub,requestId).first();
}

export async function readSubscriptionRow(db,id){
  return await db.prepare(`SELECT ${presentedProjection} FROM subscriptions WHERE id=?`).bind(id).first();
}

export async function readOwnedSubscriptionRow(db,ownerSub,subscriptionId){
  return await db.prepare(`SELECT ${presentedProjection} FROM subscriptions WHERE id=? AND owner_sub=?`)
    .bind(subscriptionId,ownerSub).first();
}

export async function readSubscriptionRowsForList(db,ownerSub){
  return (await db.prepare(`SELECT ${presentedProjection} FROM subscriptions
    WHERE owner_sub=? ORDER BY priority,created_at,id,deleted_at`).bind(ownerSub).all()).results;
}

export async function readRuntimeRowsForOwner(db,ownerSub){
  return (await db.prepare(`SELECT ${runtimeProjection} FROM subscriptions WHERE owner_sub=?`).bind(ownerSub).all()).results;
}

export async function readRuntimeRowsForOwners(db,ownerSubs){
  const owners=[...new Set(ownerSubs)];
  if(!owners.length)return [];
  return (await db.prepare(`SELECT ${runtimeProjection} FROM subscriptions
    WHERE owner_sub IN (${owners.map(()=>'?').join(',')}) ORDER BY priority,created_at,id`).bind(...owners).all()).results;
}

// Active targets with their presentation fields, plus the saved ids a delete
// froze. Callers keep their own date formatting and access decisions.
export async function readSubscriptionTargetsView(db,row){
  const targets=(await db.prepare(`SELECT t.source_id AS sourceId,t.effective_from AS effectiveFrom,s.name AS sourceName
    FROM subscription_sources t JOIN sources s ON s.id=t.source_id
    WHERE t.subscription_id=? AND t.removed_at IS NULL ORDER BY t.source_id`).bind(row.id).all()).results;
  const activeIds=targets.map(target=>target.sourceId);
  if(row.deletedAt===null||row.deletedAt===undefined)return {targets,savedSourceIds:activeIds};
  const deletedSnapshot=await db.prepare('SELECT deleted_source_ids_json FROM subscriptions WHERE id=?').bind(row.id).first();
  // The row can disappear between the two reads; fall back to active ids like
  // the original inline code did instead of dereferencing a null snapshot.
  return {targets,savedSourceIds:deletedSnapshot?JSON.parse(deletedSnapshot.deleted_source_ids_json):activeIds};
}

// This list is the RSS ETag's target identity as well as the edit validation
// and derived-write guard input. It deliberately stays independent of the
// sources join: a missing or renamed sources row must neither drop a target
// from the guard nor change the ETag.
export async function readSubscriptionTargetIds(db,subscriptionId){
  return (await db.prepare(`SELECT source_id AS sourceId FROM subscription_sources
    WHERE subscription_id=? AND removed_at IS NULL ORDER BY source_id`).bind(subscriptionId).all()).results;
}
