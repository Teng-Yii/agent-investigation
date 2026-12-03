import { posix } from "node:path";
import { runSshPython } from "./ssh.js";
import {
  SourceError,
  type SourceAdapter,
  type SshLogsConfig,
  type CollectedEvidence,
  type CollectionRequest,
} from "./types.js";

function validate(config: SshLogsConfig, request?: CollectionRequest) {
  const paths = [config.currentPath, ...config.archivePatterns];
  if (
    config.archivePatterns.length > 32 ||
    paths.some(
      (path, index) =>
        !posix.isAbsolute(path) ||
        path !== posix.normalize(path) ||
        [...path].some((character) => character.charCodeAt(0) < 32) ||
        path.length > 4096 ||
        [...(index === 0 ? path : posix.dirname(path))].some((character) =>
          "*?[]".includes(character),
        ) ||
        (index > 0 && posix.basename(path).includes("**")),
    )
  ) {
    throw new SourceError("INVALID_INPUT", "Invalid configured log paths");
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: config.timezone });
  } catch {
    throw new SourceError("INVALID_INPUT", "Invalid log timezone");
  }
  if (
    request &&
    (request.kind !== "logs" ||
      typeof request.query !== "string" ||
      request.query.length > 4096 ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
        request.timeStart,
      ) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
        request.timeEnd,
      ) ||
      !Number.isFinite(Date.parse(request.timeStart)) ||
      !Number.isFinite(Date.parse(request.timeEnd)) ||
      Date.parse(request.timeStart) > Date.parse(request.timeEnd))
  ) {
    throw new SourceError(
      "INVALID_INPUT",
      "Logs require an explicit ISO time range and literal query",
    );
  }
}

// Uses directory descriptors and O_NOFOLLOW at every path component. Neither a
// filename nor request text is evaluated by the remote shell or Python runtime.
const LOG_HELPER = String.raw`
import sys,json,os,stat,gzip,zlib,fnmatch,re,datetime,time
from zoneinfo import ZoneInfo
p=json.load(sys.stdin); c=p['config']; lim=p['limits']; tz=ZoneInfo(c['timezone'])
end_at=time.monotonic()+lim['timeoutMs']/1000
UTC=datetime.timezone.utc

def open_safe(path, directory=False):
    parts=path.strip('/').split('/'); fd=os.open('/',os.O_RDONLY|os.O_DIRECTORY)
    try:
        for i,part in enumerate(parts):
            flags=os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK
            if i<len(parts)-1 or directory: flags|=os.O_DIRECTORY
            nxt=os.open(part,flags,dir_fd=fd); os.close(fd); fd=nxt
        if not directory and not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('not regular')
        result=fd; fd=None; return result
    finally:
        if fd is not None: os.close(fd)

def iso(d): return d.astimezone(UTC).isoformat().replace('+00:00','Z')
def parse(value):
    d=datetime.datetime.fromisoformat(value.replace('Z','+00:00'))
    return d.replace(tzinfo=tz) if d.tzinfo is None else d

if p['mode']=='check':
    fd=open_safe(c['currentPath']); os.close(fd)
    print(json.dumps({'ready':True,'capabilities':['logs']})); sys.exit(0)
r=p['request']; start=parse(r['timeStart']); end=parse(r['timeEnd'])
result={'text':'','truncated':False,'metadata':{'files':[],'matchedRows':0,'unparsedLines':0,'scanBytes':0,'archivesSearched':False,'partialCoverage':False,'continuityVerified':False}}
m=result['metadata']; pieces=[]; output_bytes=0; seen=set(); exhausted=False
stamp=re.compile(r'\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?')

def limited():
    return time.monotonic()>=end_at or m['scanBytes']>=lim['maxScanBytes']
def truncate():
    result['truncated']=True; m['partialCoverage']=True

def scan(path):
    global output_bytes,exhausted
    if path in seen: return
    if len(seen)>=lim['maxFiles'] or limited(): truncate(); exhausted=True; return
    seen.add(path); info={'path':path,'timeStart':None,'timeEnd':None,'unparsedLines':0,'scanBytes':0}; m['files'].append(info)
    first=last=None
    try:
        fd=open_safe(path)
        with os.fdopen(fd,'rb') as raw:
            stream=gzip.GzipFile(fileobj=raw) if path.endswith('.gz') else raw
            try:
                line_no=0
                while True:
                    if limited(): truncate(); exhausted=True; break
                    budget=lim['maxScanBytes']-m['scanBytes']
                    line=stream.readline(min(budget,lim['maxBytes'])+1)
                    if not line: break
                    line_no+=1
                    used=min(len(line),budget); m['scanBytes']+=used; info['scanBytes']+=used
                    if len(line)>budget or len(line)>lim['maxBytes']: truncate(); exhausted=True; break
                    text=line.decode('utf-8','replace'); match=stamp.search(text); instant=None
                    if match:
                        try: instant=parse(match.group(0))
                        except ValueError: pass
                    if instant is None:
                        m['unparsedLines']+=1; info['unparsedLines']+=1; m['partialCoverage']=True; continue
                    first=instant if first is None or instant<first else first
                    last=instant if last is None or instant>last else last
                    if start<=instant<=end and r['query'] in text:
                        entry=path+':'+str(line_no)+': '+text.rstrip('\r\n')+'\n'; size=len(entry.encode('utf8'))
                        if m['matchedRows']>=lim['maxRows'] or output_bytes+size>lim['maxBytes']:
                            truncate(); exhausted=True; break
                        pieces.append(entry); output_bytes+=size; m['matchedRows']+=1
            finally:
                if stream is not raw: stream.close()
    except (OSError,ValueError,EOFError,zlib.error):
        info['unreadable']=True; m['partialCoverage']=True
    if first is not None: info['timeStart']=iso(first); info['timeEnd']=iso(last)

scan(c['currentPath'])
if r['includeArchives'] or m['matchedRows']==0:
    m['archivesSearched']=True
    enumerated=0
    for pattern in c['archivePatterns']:
        if exhausted: break
        directory,name=os.path.split(pattern)
        fd=None
        try:
            fd=open_safe(directory,True)
            with os.scandir(fd) as entries:
                for entry in entries:
                    enumerated+=1
                    if enumerated>min(10000,lim['maxFiles']*100) or limited(): truncate(); exhausted=True; break
                    if fnmatch.fnmatchcase(entry.name,name): scan(os.path.join(directory,entry.name))
                    if exhausted: break
        except (OSError,ValueError): m['partialCoverage']=True
        finally:
            if fd is not None: os.close(fd)
covered=sorted((parse(f['timeStart']),parse(f['timeEnd'])) for f in m['files'] if f['timeStart'] is not None)
frontier=start; started=False
for lower,upper in covered:
    if upper<start or lower>end: continue
    if lower>frontier: m['partialCoverage']=True
    if lower<=start<=upper: started=True
    frontier=max(frontier,upper)
if not started or frontier<end: m['partialCoverage']=True
m['coverageBasis']='observed-timestamp-ranges'
result['text']=''.join(pieces)
print(json.dumps(result))
`;

export const sshLogsAdapter: SourceAdapter<SshLogsConfig> = {
  async check(config, context) {
    validate(config);
    const result = await runSshPython(
      config.ssh,
      LOG_HELPER,
      { mode: "check", config, limits: context.limits },
      context,
    );
    try {
      return JSON.parse(result);
    } catch {
      throw new SourceError("UNAVAILABLE", "Invalid SSH log response");
    }
  },
  async collect(config, request, context) {
    validate(config, request);
    const result = await runSshPython(
      config.ssh,
      LOG_HELPER,
      { mode: "collect", config, request, limits: context.limits },
      context,
    );
    try {
      return JSON.parse(result) as CollectedEvidence;
    } catch {
      throw new SourceError("UNAVAILABLE", "Invalid SSH log response");
    }
  },
};
