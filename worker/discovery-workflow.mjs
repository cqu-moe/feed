import {markWorkflowRunning,readWorkflowAttempt} from './workflow-attempt.mjs';
import {WorkflowEntrypoint} from 'cloudflare:workers';
import {createSources} from './sources.mjs';
import {createTaskRuntime,failDiscoveryTask,finishDiscoveryTask} from './task-runtime.mjs';
import {runSiteTask} from './site-scheduler.mjs';

export class DiscoveryWorkflow extends WorkflowEntrypoint{
  async run(event,step){
    const {taskId,attempt}=readWorkflowAttempt(event,'discovery');
    try{
      const claimed=await markWorkflowRunning(this.env,step,taskId,attempt);
      if(!claimed)return {superseded:true};
      const result=await runSiteTask(this.env,step,taskId,attempt,'discover-page','5 minutes',
        ()=>createSources(this.env).discover(taskId,attempt));
      await step.do('finish',()=>finishDiscoveryTask(this.env,taskId,attempt,result));
      await step.do('dispatch-followups',()=>createTaskRuntime(this.env).dispatchDueOutbox());
      return result;
    }catch(error){
      await failDiscoveryTask(this.env,taskId,attempt,error);
      throw error;
    }
  }
}
