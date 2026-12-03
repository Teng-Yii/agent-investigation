import json
from .protocol import validate_protocol

def load_dataset(path, protocol, formal=False):
 with open(path,encoding='utf-8') as f:manifest=json.load(f)
 errors=validate_protocol(protocol,manifest,formal)
 if errors:raise ValueError('; '.join(errors))
 return manifest
