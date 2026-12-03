import json
from .metrics import choose_baseline,compare,compute_metrics,compare_pair

def render_report(rows):
 pending=[r for r in rows if not isinstance(r.get('passed'),bool)]
 if pending:
  result={'conclusion':'inconclusive','reason':'Reports require explicit rubric review','runs':len(rows),'ungraded':len(pending)}
 else:
  baseline=choose_baseline(rows);result=compare(rows,baseline) if baseline else {'conclusion':'inconclusive','reason':'No qualified calibration baseline'}
  result['summary']=compute_metrics(rows)
 result['context_and_ablation']=[compare_pair(rows,a,b) for a,b in [('C0','C1'),('C1','C2'),('A-no-memory','C2'),('A-no-routing','C2'),('A-no-split','C2'),('A-no-billion','C2')]]
 result['execution_mode']='real' if rows and all(r.get('execution_mode')=='real' for r in rows) else 'simulation-or-unqualified'
 result['billing_qualified']=bool(rows) and all(r.get('billing_basis') in ('invoice-verified','time-qualified') for r in rows)
 result['formal_data_ready']=len({r['case_id'] for r in rows if r.get('split')=='test' and r.get('truth_reviewed')})>=40
 if (not result['formal_data_ready'] or not result['billing_qualified'] or result['execution_mode']!='real' or any(r.get('protocol_valid') is False for r in rows)) and result['conclusion']=='meets_target':result['conclusion']='inconclusive';result['reason']='Reviewed holdout dataset incomplete'
 for pair in result['context_and_ablation']:
  if result['execution_mode']!='real' or not result['formal_data_ready'] or not result['billing_qualified']:
   pair['conclusion']='inconclusive';pair['reason']='Real reviewed experiment required'
 return '# Evaluation report\n\n'+json.dumps(result,ensure_ascii=False,indent=2)+'\n\nSynthetic runs verify engineering only. No superiority to MindBridge or real cost savings is established.\n'
