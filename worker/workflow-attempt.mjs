// Workflow launch and replay must agree on the instance that owns an attempt.
export function workflowInstanceId(taskId,attempt){
  return `task-${taskId}-a${attempt}`;
}

export function readWorkflowAttempt(event,kind){
  const {taskId,attempt}=event.payload??{};
  if(!/^[a-f0-9]{24}$/.test(taskId??'')||!Number.isSafeInteger(attempt)||attempt<1
    ||event.instanceId!==workflowInstanceId(taskId,attempt))throw new Error(`Invalid ${kind} task identity`);
  return {taskId,attempt};
}

export function markWorkflowRunning(env,step,taskId,attempt){
  const instanceId=workflowInstanceId(taskId,attempt);
  return step.do('mark-running',async()=>{
    const [task]=await env.DB.batch([
      env.DB.prepare(`UPDATE tasks SET state='running',updated_at=?
        WHERE id=? AND attempt_no=? AND state IN ('starting','running')
        AND EXISTS(SELECT 1 FROM task_attempts WHERE task_id=? AND attempt_no=? AND workflow_instance_id=?) RETURNING id`)
        .bind(Date.now(),taskId,attempt,taskId,attempt,instanceId),
      env.DB.prepare(`UPDATE task_attempts SET state='running' WHERE task_id=? AND attempt_no=?
        AND workflow_instance_id=? AND EXISTS(SELECT 1 FROM tasks WHERE id=? AND attempt_no=? AND state='running')`)
        .bind(taskId,attempt,instanceId,taskId,attempt),
    ]);
    return task.results.length>0;
  });
}
