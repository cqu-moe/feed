import {admitDiscovery,backfillTaskSql} from './backfill-control.mjs';
import {ValidationError} from './task-statements.mjs';
import {clampedInteger,cleanError} from './utils.mjs';

export function launchDelaySeconds(dueAt,timestamp){
  const remaining=Number(dueAt)-Number(timestamp);
  return remaining>0?Math.ceil(remaining/1000):0;
}

export async function sendPersistedOutbox(env,target,row,timestamp){
  const message=JSON.parse(row.payload_json);
  const delaySeconds=row.topic==='feed-jobs'
    ?launchDelaySeconds((await env.DB.prepare('SELECT due_at FROM tasks WHERE id=?').bind(message.taskId).first())?.due_at,timestamp)
    :0;
  await target.send(message,delaySeconds>0?{contentType:'json',delaySeconds}:{contentType:'json'});
}

export function launchReplayWindow(env){
  return clampedInteger(env.TASK_LAUNCH_REPLAY_AFTER_MS,15*60*1000,60*1000,24*60*60*1000);
}

export function createOutboxDispatcher(env,{now=Date.now,queue=env.FEED_JOBS}={}){
  function queueFor(topic){
    const target=topic==='feed-jobs'?queue:topic==='feed-events'?env.FEED_EVENTS:env.FEED_MAIL;
    if(!target)throw new Error(`Queue binding unavailable for ${topic}`);
    return target;
  }

  async function dispatch(row,target,timestamp){
    const message=JSON.parse(row.payload_json);
    if(row.topic==='feed-jobs'&&env.SOURCE_MANAGEMENT_ENABLED==='true'
      &&!await admitDiscovery(env,message.taskId,message.attempt,timestamp))return false;
    // A crash after sending can repeat delivery. The consumer owns idempotency.
    await sendPersistedOutbox(env,target,row,timestamp);
    await env.DB.prepare(`UPDATE outbox SET state='sent',attempts=attempts+1,last_error=NULL,updated_at=?
      WHERE id=? AND state='queued' AND available_at<=?`).bind(timestamp,row.id,timestamp).run();
    return true;
  }

  async function postpone(row,error,timestamp){
    const delay=Math.min(6*60*60*1000,60_000*2**Math.min(row.attempts,9));
    await env.DB.prepare(`UPDATE outbox SET attempts=attempts+1,last_error=?,available_at=?,updated_at=?
      WHERE id=? AND state='queued'`).bind(cleanError(error),timestamp+delay,timestamp,row.id).run();
  }

  return {
    async dispatchOutbox(outboxId){
      if(!/^[a-f0-9]{24}$/.test(outboxId??''))throw new ValidationError('outboxId must be a 24-character lowercase hex id');
      const timestamp=now();
      const row=await env.DB.prepare("SELECT * FROM outbox WHERE id=? AND state='queued' AND available_at<=?")
        .bind(outboxId,timestamp).first();
      if(!row)return false;
      const target=queueFor(row.topic);
      try{return await dispatch(row,target,timestamp);}
      catch(error){await postpone(row,error,timestamp);throw error;}
    },

    async dispatchDueOutbox(limit=20){
      const timestamp=now(),size=clampedInteger(limit,20,1,100);
      const lane="CASE WHEN t.kind='discover' THEN 0 WHEN t.kind='backfill' THEN 2 ELSE 1 END";
      // Read a bounded candidate batch from each lane: exhausted live permits
      // must not hide history or events that still have capacity to dispatch.
      const rows=await env.DB.prepare(`WITH candidates AS (
        SELECT o.*,${lane} AS dispatch_lane,
          ROW_NUMBER() OVER(PARTITION BY ${lane} ORDER BY o.available_at,o.id) AS lane_rank
        FROM outbox o LEFT JOIN tasks t ON o.topic='feed-jobs' AND t.id=json_extract(o.payload_json,'$.taskId')
        WHERE o.state='queued' AND o.available_at<=?
          AND (o.topic<>'feed-jobs' OR NOT EXISTS(SELECT 1 FROM outbox_receipts r WHERE r.outbox_id=o.id
            AND o.last_error IS NULL AND r.last_replayed_at>?))
          ${env.SOURCE_MANAGEMENT_ENABLED==='true'?`AND (t.kind IS NULL OR t.kind<>'backfill' OR (t.state IN ('queued','starting','running')
            AND t.attempt_no=json_extract(o.payload_json,'$.attempt') AND ${backfillTaskSql()}))`:''})
        SELECT * FROM candidates WHERE lane_rank<=? ORDER BY dispatch_lane,available_at,id`).bind(timestamp,timestamp-launchReplayWindow(env),size).all();
      const dispatched=[];
      for(const row of rows.results){
        if(dispatched.length>=size)break;
        try{
          if(await dispatch(row,queueFor(row.topic),timestamp))dispatched.push(row.id);
        }catch(error){await postpone(row,error,timestamp);}
      }
      return dispatched;
    },
  };
}
