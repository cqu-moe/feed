import {markWorkflowRunning,readWorkflowAttempt} from './workflow-attempt.mjs';
import {WorkflowEntrypoint} from 'cloudflare:workers';
import {createTaskRuntime,failOcrTask,finishOcrTask} from './task-runtime.mjs';
import {processOcrTask} from './archive-ocr.mjs';

export class ArchiveOcrWorkflow extends WorkflowEntrypoint{
  async run(event,step){
    const {taskId,attempt}=readWorkflowAttempt(event,'OCR');
    try{
      const claimed=await markWorkflowRunning(this.env,step,taskId,attempt);
      if(!claimed)return {superseded:true};
      const result=await step.do('extract',{retries:{limit:0,delay:'30 seconds'},timeout:'10 minutes'},
        ()=>processOcrTask(this.env,taskId,attempt));
      await step.do('finish',()=>finishOcrTask(this.env,taskId,attempt,result));
      await createTaskRuntime(this.env).dispatchDueOutbox().catch(()=>{});
      return result;
    }catch(error){
      await failOcrTask(this.env,taskId,attempt,error);
      throw error;
    }
  }
}
