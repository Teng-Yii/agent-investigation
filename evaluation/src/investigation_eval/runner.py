import time
class EvaluationClient:
 def __init__(self,transport,mode='test',authorized_limits=None):
  self.transport=transport;self.mode=mode;self.authorized_limits=authorized_limits
 def run_case(self,case_id,arm,repeat,experiment_id,config_hash):
  if self.mode=='real' and not self.authorized_limits:raise ValueError('Explicit experiment and per-run spending authorization required')
  started=self.transport('POST','/evaluation/runs',dict(caseId=case_id,arm=arm,repeat=repeat,experimentId=experiment_id,configHash=config_hash))
  deadline=time.monotonic()+360
  while time.monotonic()<deadline:
   row=self.transport('GET','/evaluation/runs/'+started['runId'],None)
   if row['state'] in ('finished','unknown'):
    row['billing_state']=row['state']
    for key in ('expense','judge_expense'):
     if row.get(key) is not None:row[key]=int(row[key])
    return row
   time.sleep(.1)
  raise TimeoutError('Outcome unresolved; reconcile run id before retry')
