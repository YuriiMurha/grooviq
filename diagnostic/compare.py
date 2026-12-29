from pathlib import Path
import math, json, statistics
d=Path('results')
prev,after=[json.loads((d/f'{name}.json').read_text()) for name in ['before','after']]
labels=json.loads((d/'before-labels.json').read_text())
assert labels==json.loads((d/'after-labels.json').read_text())
assert len(prev)==len(after)==24
def key(cell):return tuple(cell[i] for i in ['clips','channels','populated','draw'])
assert len(set(map(key,prev)))==24
def shape(row): return tuple(row[i] for i in ('bytes','undo_bytes','redo_bytes','view_bytes','expanded_notes'))
stages={'history':['history_diff','history_stage','history_admit'],'save':['save_support','save_encode_drop'],'song':['song_setup','song_sources','song_expand','song_finish'],'publish':['prepare_mixer','controller','install'],'total':['edit'],'undo':['undo'],'redo':['redo']}
for a,b in zip(prev,after):
 assert key(a)==key(b)
 assert len(a['samples'])==len(b['samples'])==21
 assert len(set(map(shape,a['samples']+b['samples'])))==1
 for row in a['samples']+b['samples']:
  assert sum(row[k] for k in labels+['parse','serialize'])==row['edit']
 def report(cell,fields):
  values=sorted(sum(row[k] for k in fields)/1e6 for row in cell['samples'])
  return statistics.median(values),values[math.ceil(.95*len(values))-1]
 print('cell',*key(a))
 for stage,fields in stages.items():
  m,p=report(a,fields)
  n,q=report(b,fields)
  print(f'{stage} median/p95 ms {m:.4f}/{p:.4f} to {n:.4f}/{q:.4f} median delta {100*(n/m-1):+.1f}%')
