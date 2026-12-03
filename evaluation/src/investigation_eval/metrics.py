"""Integer expense units, paired case-cluster bootstrap. No inferred model grades."""
import random
from collections import defaultdict

def unique(rows):
 result={}
 for r in rows:
  if r['run_id'] in result and result[r['run_id']]!=r:raise ValueError('conflicting run id')
  if type(r.get('passed')) is not bool:raise ValueError('explicit reviewed pass required')
  for key in ('expense','judge_expense'):
   n=r.get(key,0)
   if n is not None and (type(n) is not int or n<0):raise ValueError('invalid expense')
  result[r['run_id']]=r
 return list(result.values())

def compute_metrics(rows):
 rows=unique(rows);success=sum(r['passed'] for r in rows);unknown=any(r.get('billing_state')!='finished' or r.get('expense') is None for r in rows)
 online=sum(r.get('expense') or 0 for r in rows);judge=sum(r.get('judge_expense') or 0 for r in rows)
 return {'runs':len(rows),'successes':success,'pass_rate':success/len(rows) if rows else None,'total_expense':online+judge if not unknown else None,'known_online_expense':online,'known_judge_expense':judge,'cost_per_success':(online+judge)/success if success and not unknown else None,'cost_status':'inconclusive' if unknown else 'defined' if success else 'undefined'}

def choose_baseline(calibration):
 hashes={r.get("config_hash") for r in calibration}
 if len(hashes)!=1 or not all(hashes):return None
 eligible=[]
 for rank,arm in enumerate(('B1','B2','B3')):
  rows=[r for r in calibration if r['arm']==arm and r['split']=='calibration'];m=compute_metrics(rows)
  complete=all(len(rs)==3 and {r['repeat'] for r in rs}=={0,1,2} for rs in ([r for r in rows if r['case_id']==c] for c in {r['case_id'] for r in rows}))
  if complete and len(set(r['case_id'] for r in rows))>=12 and m['cost_status']=='defined' and m['pass_rate']>=.85:eligible.append((m['cost_per_success'],rank,arm))
 return min(eligible)[2] if eligible else None

def compare(rows,baseline,min_cases=40,expected_repeats=3):
 inconclusive={'conclusion':'inconclusive'}
 hashes={r.get("config_hash") for r in rows}
 if len(hashes)!=1 or not all(hashes):return inconclusive
 if baseline not in ('B1','B2','B3'):return inconclusive
 rows=unique([r for r in rows if r['arm'] in (baseline,'B4') and r['split']=='test']);arms={a:[r for r in rows if r['arm']==a] for a in (baseline,'B4')}
 stats={a:compute_metrics(rs) for a,rs in arms.items()};result={**inconclusive,'arms':stats,'baseline':baseline,'seed':20261111,'samples':10000}
 if any(m['cost_status']!='defined' for m in stats.values()):return result
 grouped={a:defaultdict(list) for a in arms}
 for a,rs in arms.items():
  for r in rs:grouped[a][r['case_id']].append(r)
 cases=sorted(grouped[baseline]);expected=set(range(expected_repeats))
 if len(cases)<min_cases or set(cases)!=set(grouped['B4']):return result
 for case in cases:
  for a in arms:
   rs=grouped[a][case]
   if len(rs)!=expected_repeats or {r['repeat'] for r in rs}!=expected:return result
  if {r['source_family'] for r in grouped[baseline][case]}!={r['source_family'] for r in grouped['B4'][case]}:return result
 # Preserve repeats and related variants inside source-family clusters.
 clusters=defaultdict(list)
 for c in cases:clusters[grouped[baseline][c][0]['source_family']].append(c)
 if len(clusters)<min_cases:return result
 summaries={a:{} for a in arms}
 for a in arms:
  for family,cs in clusters.items():
   rs=[r for c in cs for r in grouped[a][c]];summaries[a][family]=(len(rs),sum(r['passed'] for r in rs),sum(r['expense']+r.get('judge_expense',0) for r in rs))
 rng=random.Random(20261111);keys=list(clusters);diffs=[];ratios=[]
 for _ in range(10000):
  picked=rng.choices(keys,k=len(keys));scores={}
  for a in arms:
   n=sum(summaries[a][k][0] for k in picked);s=sum(summaries[a][k][1] for k in picked);cost=sum(summaries[a][k][2] for k in picked)
   if not s or not cost:return result
   scores[a]=(s/n,cost/s)
  diffs.append(scores['B4'][0]-scores[baseline][0]);ratios.append(scores['B4'][1]/scores[baseline][1])
 def interval(values):
  values.sort();return [values[249],values[9749]]
 quality=interval(diffs);cost=interval(ratios);review=[]
 for category in {r.get('category','unknown') for r in rows}:
  by={a:compute_metrics([r for r in arms[a] if r.get('category','unknown')==category]) for a in arms}
  if any(v['runs']==0 for v in by.values()):return result
  if by['B4']['pass_rate']<by[baseline]['pass_rate']-.10:review.append(category)
 ok=stats['B4']['pass_rate']>=.85 and stats[baseline]['pass_rate']>=.85 and quality[0]>=-.05 and cost[1]<.80 and not review
 return {**result,'quality_diff_ci':quality,'cost_ratio_ci':cost,'review_required':review,'conclusion':'meets_target' if ok else 'does_not_meet_target'}

def compare_pair(rows,baseline,candidate):
 selected=[r for r in rows if r.get('arm') in (baseline,candidate)]
 if not selected or any(type(r.get('passed')) is not bool for r in selected):return {'baseline':baseline,'candidate':candidate,'conclusion':'inconclusive','reason':'Missing or ungraded paired runs'}
 mapped=[{**r,'arm':'B1' if r['arm']==baseline else 'B4'} for r in selected]
 result=compare(mapped,'B1')
 if 'arms' in result:result['arms']={baseline:result['arms']['B1'],candidate:result['arms']['B4']}
 return {**result,'baseline':baseline,'candidate':candidate}
