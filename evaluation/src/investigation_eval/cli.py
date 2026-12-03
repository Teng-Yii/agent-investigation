import argparse,json,uuid,pathlib
from .http import LocalTransport
from .runner import EvaluationClient
from .report import render_report

def main():
 parser=argparse.ArgumentParser(description='Local fake-mode evaluation; no real API credentials.')
 parser.add_argument('--url',default='http://127.0.0.1:4321');sub=parser.add_subparsers(dest='command',required=True)
 run=sub.add_parser('run');run.add_argument('--cases',nargs='+',required=True);run.add_argument('--arms',nargs='+',default=['B1','B2','B3','B4']);run.add_argument('--repeats',type=int,default=1);run.add_argument('--total',type=int,required=True);run.add_argument('--per-run',type=int,required=True);run.add_argument('--output',required=True)
 export=sub.add_parser('export');export.add_argument('--experiment',required=True);export.add_argument('--output',required=True)
 report=sub.add_parser('report');report.add_argument('--input',required=True);report.add_argument('--output',required=True)
 a=parser.parse_args()
 if a.command=='report':
  rows=[json.loads(s) for s in pathlib.Path(a.input).read_text().splitlines() if s.strip()];pathlib.Path(a.output).write_text(render_report(rows));return
 transport=LocalTransport(a.url)
 if a.command=='export':rows=transport('GET','/evaluation/runs?experimentId='+urllib_quote(a.experiment),None)
 else:
  catalog=transport('GET','/evaluation/catalog',None)
  if not 1<=a.repeats<=3 or any(x not in catalog['arms'] for x in a.arms) or any(x not in {c['id'] for c in catalog['cases']} for x in a.cases):raise ValueError('Unknown case/arm or repeat count')
  real=transport.runtime.get('mode')=='real'
  if real and a.total!=int(transport.runtime['totalUnits']):raise ValueError('CLI total must match the already authorized real session cap')
  experiment=transport.runtime['experimentId'] if real else 'cli-'+str(uuid.uuid4());config=transport('POST','/evaluation/experiments',dict(id=experiment,total=str(a.total),perRun=str(a.per_run),configHash=catalog['configHash']))
  print('experiment='+experiment,flush=True);client=EvaluationClient(transport,mode='real' if real else 'test',authorized_limits={'total':a.total,'per_run':a.per_run} if real else None);rows=[]
  output=pathlib.Path(a.output)
  if output.exists():raise ValueError('Output already exists; choose a new file')
  with output.open('x') as f:
   for case in a.cases:
    for arm in a.arms:
     for repeat in range(a.repeats):
      row=client.run_case(case,arm,repeat,experiment,config['configHash']);f.write(json.dumps(row,ensure_ascii=False)+'\n');f.flush();rows.append(row)
  return
 pathlib.Path(a.output).write_text(''.join(json.dumps(normalize(r),ensure_ascii=False)+'\n' for r in rows))
def urllib_quote(value):
 from urllib.parse import quote
 return quote(value,safe='')
def normalize(r):
 r={**r,'billing_state':r['state']}
 for k in ('expense','judge_expense'):
  if r.get(k) is not None:r[k]=int(r[k])
 return r
if __name__=='__main__':main()
