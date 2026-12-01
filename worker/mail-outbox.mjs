import {sha} from './utils.mjs';

// Outbox identity and payload share one lifetime: both derive from the same
// message attempt. Claim eligibility and conflict handling stay with each producer.
export async function mailOutbox(messageId,attempt){
  const outboxId=(await sha(`mail:${messageId}:${attempt}`)).slice(0,24);
  return {
    outboxId,
    dedupeKey:`send-mail:${messageId}:${attempt}`,
    payloadJson:JSON.stringify({v:1,type:'send-mail',outboxId,messageId}),
  };
}

// The provider idempotency key spans every attempt of one message, so it is
// intentionally separate from the per-attempt outbox identity.
export function mailProviderKey(messageId){
  return `feed-mail/${messageId}`;
}
