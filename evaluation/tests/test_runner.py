from investigation_eval.runner import EvaluationClient

def test_real_no_authorization_does_not_send():
 calls=[];client=EvaluationClient(lambda *x:calls.append(x),mode='real')
 try:client.run_case('x','B1',0,'e','hash');assert False
 except ValueError:pass
 assert not calls

def test_poll_preserves_unknown():
 calls=[]
 def transport(method,path,data):
  calls.append(path);return {'runId':'r'} if method=='POST' else {'state':'unknown','run_id':'r'}
 assert EvaluationClient(transport).run_case('x','B1',0,'e','hash')['state']=='unknown'

def test_report_retains_ungraded_runs_as_inconclusive():
 from investigation_eval.report import render_report
 output=render_report([{'run_id':'r','case_id':'x','passed':None,'split':'dev','state':'finished'}])
 assert 'inconclusive' in output and 'ungraded' in output

def test_transport_refuses_remote_destination_before_network():
 from investigation_eval.http import LocalTransport
 try:LocalTransport('https://example.com');assert False
 except ValueError:pass

def test_simulation_cannot_be_published_as_formal_advantage():
 from investigation_eval.report import render_report
 import json
 rows=[]
 for split,n in [('calibration',12),('test',40)]:
  for arm,cost in [('B1',10),('B4',5)]:
   for i in range(n):
    for repeat in range(3):rows.append(dict(run_id=f'{split}-{arm}-{i}-{repeat}',case_id=f'{split}-{i}',source_family=f'{split}-{i}',split=split,arm=arm,repeat=repeat,expense=cost,judge_expense=0,passed=True,billing_state='finished',config_hash='same',category='sql',truth_reviewed=True,execution_mode='test'))
 out=render_report(rows)
 assert '"conclusion": "meets_target"' not in out
 assert 'simulation-or-unqualified' in out
