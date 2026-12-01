import {markWorkflowRunning,readWorkflowAttempt} from './workflow-attempt.mjs';
import {WorkflowEntrypoint} from 'cloudflare:workers';
import {createArchive} from './archive.mjs';
import {createTaskRuntime,failCaptureTask,finishCaptureTask} from './task-runtime.mjs';
import {runSiteTask} from './site-scheduler.mjs';

export class CaptureWorkflow extends WorkflowEntrypoint{
  async run(event,step){
    const {taskId,attempt}=readWorkflowAttempt(event,'capture');
    try{
      const claimed=await markWorkflowRunning(this.env,step,taskId,attempt);
      if(!claimed)return {superseded:true};
      const result=await runSiteTask(this.env,step,taskId,attempt,'capture','10 minutes',
        siteAdmission=>createArchive(this.env).captureTask(taskId,attempt,{siteAdmission}));
      await step.do('finish',()=>finishCaptureTask(this.env,taskId,attempt,result));
      // OCR tasks and check-ready messages are committed with capture; dispatch them
      // after the durable task receipt so a Queue outage cannot lose the handoff.
      await createTaskRuntime(this.env).dispatchDueOutbox().catch(()=>{});
      return result;
    }catch(error){
      await failCaptureTask(this.env,taskId,attempt,error);
      throw error;
    }
  }
}
