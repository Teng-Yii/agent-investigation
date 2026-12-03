from investigation_eval.metrics import compute_metrics, compare

def row(i=0,arm='B1',passed=False,expense=10,**kw):
 return dict(case_id=str(i),source_family=str(i),split='test',arm=arm,repeat=0,run_id=f'{arm}-{i}',expense=expense,judge_expense=0,passed=passed,latency=1,evidence_errors=0,config_hash='frozen',billing_state='finished',category='sql',**kw)
def test_duplicate_run_not_double_charged():
 r=row();assert compute_metrics([r,r])['total_expense']==10
 def_invalid={**r,'expense':11}
 try:compute_metrics([r,def_invalid]);assert False
 except ValueError:pass
def test_no_success_undefined():
 assert compute_metrics([row()])['cost_per_success'] is None
 assert compute_metrics([row()])['cost_status']=='undefined'
def test_unknown_never_excluded_from_claim():
 r=row();r['billing_state']='unknown';r['expense']=None
 m=compute_metrics([r,row(1,passed=True)]);assert m['runs']==2;assert m['cost_status']=='inconclusive'
def test_paired_cost_and_quality_gate():
 rows=[row(i,a,True,10 if a=='B1' else 5) for a in ['B1','B4'] for i in range(40)]
 result=compare(rows,'B1',min_cases=40,expected_repeats=1);assert result['conclusion']=='meets_target';assert result['cost_ratio_ci']==[.5,.5]
def test_quality_failure_cannot_be_hidden_by_low_cost():
 rows=[row(i,a,a=='B1',10 if a=='B1' else 1) for a in ['B1','B4'] for i in range(40)];assert compare(rows,'B1',expected_repeats=1)['conclusion']!='meets_target'
def test_insufficient_or_unpaired_is_inconclusive():
 assert compare([row(0,'B1',True),row(0,'B4',True)],'B1')['conclusion']=='inconclusive'

def test_baseline_is_selected_on_calibration_not_test():
 from investigation_eval.metrics import choose_baseline
 rows=[]
 for arm,cost in [('B1',20),('B2',10),('B3',30)]:
  for i in range(12):
   for rep in range(3):
    r=row(i,arm,True,cost);r.update(split='calibration',repeat=rep,run_id=f'{arm}-{i}-{rep}');rows.append(r)
 assert choose_baseline(rows)=='B2'

def test_unknown_or_mismatched_repeats_cannot_pass_comparison():
 rows=[row(i,a,True,10) for a in ['B1','B4'] for i in range(40)];rows[-1]['billing_state']='unknown'
 assert compare(rows,'B1',expected_repeats=1)['conclusion']=='inconclusive'
 rows[-1]['billing_state']='finished';rows[-1]['repeat']=1
 assert compare(rows,'B1',expected_repeats=1)['conclusion']=='inconclusive'

def test_mixed_or_missing_frozen_configuration_is_inconclusive():
 rows=[]
 for arm,cost in [('B1',10),('B4',5)]:
  for i in range(40):
   for rep in range(3):
    r=row(i,arm,True,cost);r.update(repeat=rep,run_id=f'{arm}-{i}-{rep}',config_hash=arm);rows.append(r)
 assert compare(rows,'B1')['conclusion']=='inconclusive'
 for r in rows:r['config_hash']=''
 assert compare(rows,'B1')['conclusion']=='inconclusive'
