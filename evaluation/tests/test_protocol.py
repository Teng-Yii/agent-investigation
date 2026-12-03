from investigation_eval.protocol import validate_protocol

def base():
 return {'arms': {a:{'context':'native','tools':['material_read'],'memory':'cold'} for a in ['B1','B2','B3','B4']},'write_test_answers_to_memory':False}, {'cases':[{'id':'x','source_family':'f','split':'dev','source':'synthetic','license':'project fixture','truth_reviewed':False}]}
def test_split_leakage():
 p,m=base();m['cases'].append({**m['cases'][0],'id':'y','split':'test'});assert 'source_family crosses splits' in validate_protocol(p,m)
def test_answers_never_become_memory():
 p,m=base();p['write_test_answers_to_memory']=True;assert validate_protocol(p,m)
def test_comparison_controls():
 p,m=base();p['arms']['B2']['context']='billion';assert validate_protocol(p,m)
def test_formal_requires_reviewed_complete_data():
 p,m=base();assert validate_protocol(p,m,formal=True);assert not validate_protocol(p,m)
