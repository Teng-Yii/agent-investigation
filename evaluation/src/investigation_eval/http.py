"""Same-origin local workbench client. Cookies/CSRF stay in memory."""
import http.cookiejar,json,urllib.request,urllib.parse
class LocalTransport:
 def __init__(self,base='http://127.0.0.1:4321'):
  u=urllib.parse.urlparse(base)
  if u.scheme!='http' or u.hostname!='127.0.0.1' or (u.port is None or not 1 <= u.port <= 65535) or u.path not in ('','/') or u.username is not None or u.password is not None or u.query or u.fragment:raise ValueError('Only local workbench endpoints allowed')
  self.base=base.rstrip('/');self.opener=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()));bootstrap=self('GET','/bootstrap',None);self.csrf=bootstrap['csrf'];self.runtime=bootstrap.get('runtime',{'mode':'demo'})
 def __call__(self,method,path,data):
  if not path.startswith('/') or '..' in path or '://' in path:raise ValueError('Invalid local route')
  body=json.dumps(data).encode() if data is not None else None
  headers={'Origin':self.base,'Content-Type':'application/json'}
  if method!='GET':headers['X-CSRF-Token']=self.csrf
  req=urllib.request.Request(self.base+'/api'+path,data=body,headers=headers,method=method)
  with self.opener.open(req,timeout=30) as res:return json.load(res)
