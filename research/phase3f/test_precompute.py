from precompute import *
from tempfile import TemporaryDirectory
from shutil import copy
import sqlite3
def reject(fn):
    try:fn()
    except ValueError:return
    raise AssertionError('未攔截')
def suite(src,t,target):
    with TemporaryDirectory() as tmp:
        for name in ['manifest.json','summary.json','TWSE-compact.json']:copy(src/name,tmp)
        assert build(tmp,t)['status']=='R1_ONLY'
        rows,key=inputs(tmp,t)
        db=sqlite3.connect(':memory:')
        db.execute('CREATE TABLE daily_prices(market,trade_date,stock_id,close,high,low,volume,reference_price)')
        data=list(csv.reader((src/'bars.csv').read_text().splitlines()))[1:]
        db.executemany("INSERT INTO daily_prices VALUES('TWSE',?,?,?,?,?,?,?)",[(d,i,*map(float,r)) for d,i,*r in data])
        raw=db.execute(query(rows,t)).fetchone()[0]
        path=Path(tmp)/'bars.json'
        path.write_text(raw)
        rec=build(tmp,t)
        assert rec['status']=='READY',rec.get('reason')
        expected=list(csv.reader((src/'study.csv').read_text(encoding='utf-8-sig').splitlines()))[1:]
        assert rec['w30']==[r[0] for r in expected]
        assert rec['r1']==[r[0] for r in sorted(expected,key=lambda x:int(x[7]))]
        assert {x['code']:x['kind'] for x in rec['study']}=={r[0]:r[2] for r in expected}
        at=lambda h:datetime.fromisoformat(target+'T'+h+'+08:00')
        rec['created']=t+'T20:30:00+08:00'
        rec['checksum']=digest({k:v for k,v in rec.items() if k!='checksum'})
        checkit=lambda a,b:verify(rec,tmp,t,target,at(b),at(a))
        assert checkit('08:50','08:51')=='READY'
        reject(lambda:checkit('08:49','08:51'))
        reject(lambda:checkit('08:50','09:00'))
        for bad in [json.loads(raw)[1:],json.loads(raw)*2]:
            path.write_text(json.dumps(bad))
            assert build(tmp,t)['status']=='R1_ONLY'
        rec['coverage']=0
        reject(lambda:checkit('08:50','08:51'))
        p=Path(tmp)/'manifest.json'
        p.write_text(json.dumps(dict(json.loads(p.read_text()),scan_run_id='stale')))
        reject(lambda:inputs(tmp,t))
        print('PASS',len(rows),len(rec['r1']),rec['w30'][:10])
if __name__=='__main__':suite(Path(sys.argv[1]),sys.argv[2],sys.argv[3])
