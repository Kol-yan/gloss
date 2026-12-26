// A terse script as people paste it to ask for help. Invented for the tests.
export const PYTHON_SCRIPT = `import json,os,glob
from collections import defaultdict
base=os.path.expanduser('~/data/runs')
res=defaultdict(list)
files=[f for f in glob.glob(base+'/*.json') if 'old' not in f]
for f in sorted(files):
  d=json.load(open(f))
  name=os.path.basename(f)
  if 'items' not in d: continue
  for it in d['items']:
    if it.get('ok') is None: continue
    res[it['kind']].append((it['ms'],name))
    # keep only the slow ones here
print('kind','count','avg')
for k,v in res.items():
  v.sort()
  ms=[x for x,_ in v]
  avg=sum(ms)/len(ms)
  print(k,len(v),round(avg,1))
  for m,n in v[-3:]:
    print('  ',m,n)
best=min(res,key=lambda k:sum(x for x,_ in res[k]))
print('best is',best)
tot=0
for k in res:
  for a,b in res[k]:
    tot+=a
    if a>1000: print('too slow',b)
with open('out.csv','w') as o:
  for k in res: o.write(k+','+str(len(res[k]))+'\\n')
print(tot)`;

/** "Look at the script, please." in Russian. */
export const RUSSIAN_ASK = "\u041f\u043e\u0441\u043c\u043e\u0442\u0440\u0438 \u0441\u043a\u0440\u0438\u043f\u0442, \u043f\u043e\u0436\u0430\u043b\u0443\u0439\u0441\u0442\u0430.";
export const BEFORE = "Here is the script I wrote yesterday.";
export const AFTER = "It work slow on big files, can you help?";
