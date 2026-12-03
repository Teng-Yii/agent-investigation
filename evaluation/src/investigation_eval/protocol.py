"""Protocol validation; never treats synthetic fixtures as reviewed truth."""
def validate_protocol(protocol, manifest, formal=False):
 errors=[];families={};ids=set();counts={'dev':0,'calibration':0,'test':0}
 for case in manifest.get('cases',[]):
  if not all(k in case for k in ('id','source_family','split','source','license','truth_reviewed')):errors.append('missing provenance');continue
  if case['id'] in ids:errors.append('duplicate case id')
  ids.add(case['id']);family=case['source_family'];split=case['split']
  if family in families and families[family]!=split:errors.append('source_family crosses splits')
  families[family]=split
  if split not in counts:errors.append('unknown split')
  else:counts[split]+=1
  if formal and case['truth_reviewed'] is not True:errors.append('truth is not human reviewed')
 if protocol.get('write_test_answers_to_memory') is not False:errors.append('test answers must not enter memory')
 arms=protocol.get('arms',{});baseline=arms.get('B1')
 if not baseline or not all(a in arms for a in ('B1','B2','B3','B4')):errors.append('missing baseline arms')
 elif any(arms[a].get(k)!=baseline.get(k) for a in ('B2','B3','B4') for k in ('context','tools','memory')):errors.append('B arms require identical context/tools/memory')
 if formal and (counts['dev']<24 or counts['calibration']<12 or counts['test']<40):errors.append('dataset incomplete')
 if formal and not protocol.get('frozen_config_hash'):errors.append('configuration not frozen')
 return errors
