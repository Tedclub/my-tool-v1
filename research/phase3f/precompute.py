"""TWSE 3B-R1 研究觀察序。只讀已在上游核對的 compact，從不發出交易指令。"""
from decimal import Decimal as D
import sys,json,csv,random,hashlib,re
from pathlib import Path
VERSION='3B-R1'
def check(ok,reason):
    if not ok: raise ValueError(reason)
def classify(r):
    code=r['stock_id']
    check(re.fullmatch('[1-9][0-9]{3}',code) and not code.startswith('91'), '股票代號異常')
    keys='close ma5 ma20 ma5_slope ma20_slope prior_20d_high volume volume_ratio r5 risk_percent rs_rank rs_excess_20_percent'.split()
    check(all(type(r[k]) in (int,D,float) and D(str(r[k])).is_finite() for k in keys),code+' 欄位缺漏')
    c,m,l,s,t,h,v,q,u,z,p,e=[D(str(r[k])) for k in keys]
    check(0<l<m<c and h>0 and u>0 and z>0 and 0<=p<=100 and q>=0 and v>=0 and abs(z-200*u/c)<D('0.000001'),code+' 數值異常')
    strong=s>0 and t>=0
    vol=q>=D('1.3')
    br=c>h
    flags=[r[k] for k in ('bullish_alignment','strengthening','price_breakout','volume_confirmed')]
    stage='BREAKOUT_CANDIDATE' if strong and br and vol else 'STRENGTHENING' if strong else 'BULLISH_ALIGNMENT'
    check(flags==[1,strong,br,vol] and r['scanner_status']==stage,code+' 旗標與數值矛盾，需查原始精度')
    bits=[p>=90,vol,abs(c-h)<=u,c-m<=u]
    score=sum(bits)
    reason='、'.join(a for a,b in [('MA5 未上升',s<=0),('MA20 下彎',t<0)] if b)
    return dict(code=code,name=r['stock_name'],strong=strong,reason=reason,bits=list(map(int,bits)),score=score if strong else None,grade=['B','B+','A-','A','A+'][score] if strong else '不評級',rs=p,ratio=q,high_gap=(c-h)/u,ma_gap=(c-m)/u,risk=z,price=c,ma5=m,ma20=l,high=h,r5=u,br=br,rs20=e)
def sortkey(x):
    return (-x['score'],-x['rs'],x['risk'],x['code'])
def rank(b,date,sha):
    rows=b['candidates'];n=len(rows);m=b['markets']['TWSE']
    check(b['scan_date']==b['expected_trade_date']==m['latest_price_date']==date and b['snapshot_hash']==sha and re.fullmatch('sha256:[a-f0-9]{64}',sha),'日期或雜湊不符')
    check(all(b[k] is True for k in ['fresh','market_data_complete','pool_complete','dates_consistent']) and b['truncated'] is False and m['integrity_verified'] is True and m['fresh'] is True and b.get('history_complete') is not False,'完整性失敗')
    check(n==b['candidate_count']==b['returned_count']==b['total_count']==m['candidate_count']==len({r['stock_id'] for r in rows}),'筆數或重複')
    check(all(r['scan_date']==date and r['market']=='TWSE' and re.fullmatch('[0-9]{4}',r['stock_id']) for r in rows),'混入其他市場或日期')
    warnings=set(b['warnings']+m['warnings']+b['quality']['warnings'])
    check(warnings<={'SCAN_COMPLETION_UNVERIFIED'},'其他警告')
    status='CONDITIONAL PASS' if warnings or b['quality'].get('scan_completion_verified') is not True or not b.get('scan_completed_at') else 'PASS'
    a=[classify(r) for r in rows]
    pool=sorted([x for x in a if x['strong']],key=sortkey)
    for j,x in enumerate(pool,1):
        x['rank']=j
        x['reason']='低於兩分' if x['score']<2 else '超過十檔上限' if j>10 else '入選觀察'
    return status,pool+sorted([x for x in a if not x['strong']],key=lambda x:x['code'])
def load(path):
    return json.loads(Path(path).read_text(encoding='utf8'),parse_float=D)

CLOSED=['2026-01-01', '2026-02-12', '2026-02-13', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-27', '2026-04-03', '2026-04-06', '2026-05-01', '2026-06-19', '2026-09-25', '2026-09-28', '2026-10-09', '2026-10-23', '2026-10-26', '2026-12-25', '2027-01-01', '2027-02-02', '2027-02-03', '2027-02-04', '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10', '2027-03-01', '2027-04-05', '2027-04-06', '2027-04-30', '2027-06-09', '2027-09-15', '2027-09-28', '2027-10-11', '2027-10-25', '2027-12-24', '2027-12-31']
def calc(i,t,bars,dates):
 days=[x for x in dates if x<=t][-26:]
 if len(days)!=26 or not all(x in bars[i] for x in days):return None
 c,h,l,v,f=map(list,zip(*(bars[i][x] for x in days)))
 mult=1.
 for j in range(-2,-27,-1):
  q=f[j+1]/c[j];check(.2<q<5,"調整比率異常")
  mult*=q;c[j]*=mult;h[j]*=mult;l[j]*=mult
 prior=lambda j:max(h[j-20:j])
 vol=lambda j:v[j]/mean(v[j-20:j])
 eps=1e-7
 events=[j for j in range(-6,-1) if c[j]>prior(j)+eps and vol(j)>=1.3]
 ma=mean(c[-6:-1]);j=events[-1] if events else None
 if c[-1]>prior(-1)+eps:typ='放量突破' if vol(-1)>=1.3 else '突破量未足'
 elif j and min(c[j+1:])<prior(j)-eps:typ='原突破已失守'
 elif j and l[-1]<=prior(j)+eps:typ='前高跌破收復' if min(l[j+1:])<prior(j)-eps else '前高回測未破'
 elif c[-2]>ma+eps and l[-1]<=ma+eps and c[-1]>ma+eps:typ='回踩前日MA5'
 elif c[-2]<=ma+eps and c[-1]>ma+eps:typ='收復前日MA5'
 else:typ='其他觀察'
 return dict(sd=stdev(100*(c[j]/c[j-1]-1) for j in range(-20,0)),typ=typ,ratio=vol(-1),high=prior(-1),ma20=mean(c[-20:]),strong=c[-1]>mean(c[-5:])>mean(c[-20:]) and c[-1]>c[-6]+eps and c[-1]>=c[-21]-eps,br=c[-1]>prior(-1)+eps,ma5=mean(c[-5:]),price=c[-1])

def validate(m,s,b,date):
 for x in (m,s,b):
  check(x['scan_date']==x['expected_trade_date']==x['markets']['TWSE']['latest_price_date']==date,'資料日不符')
  check(x['scan_run_id'] and x['scan_completed_at'] and all(x[k]==m[k] for k in ['snapshot_hash','scan_run_id','scan_completed_at','candidate_count','markets']),'批次不符')
  check(x.get('quality',x)['scan_completion_verified'] is True and not x['warnings'] and not x.get('quality',{}).get('warnings') and x['history_complete'] and x['index_history_complete'] and x['expected_trading_days']==x['actual_trading_days']==30 and not x['missing_trade_dates'] and not x['invalid_trade_dates'],'歷史或完成證明異常')
  check(all(x[k] is True for k in ['pool_complete','fresh','dates_consistent','market_data_complete']),'完整性失敗')
  if x is not m:check(not x['truncated'] and x['total_count']==x['returned_count']==m['candidate_count'],'截斷或筆數錯誤')
 return rank(b,date,m['snapshot_hash'])[1]
def inputs(folder,date):
 m,s,b=[load(Path(folder)/f) for f in ['manifest.json','summary.json','TWSE-compact.json']]
 a=validate(m,s,b,date)
 check(all(D(str(x[k])).is_finite() for x in b['candidates'] for k in ['ma20_deviation_percent','distance_to_20d_high_percent']), '乖離或前高距離缺漏')
 sig=hashlib.sha256(json.dumps(b['candidates'],sort_keys=True,default=str).encode()).hexdigest()
 return a,dict(date=date,run=m['scan_run_id'],completed=m['scan_completed_at'],sha=m['snapshot_hash'],content=sig)
def gate(old,new,now,target):
 check(now.date().isoformat()==target and time(8,50)<=now.time()<time(9),'不在盤前複驗時段')
 check(old==new,'快照已變，停用舊排名')
from datetime import datetime, date as Day, time, timedelta
from zoneinfo import ZoneInfo
from statistics import mean,stdev
from collections import defaultdict,Counter
TZ=ZoneInfo('Asia/Taipei')
def window(t,n):
    d=Day.fromisoformat(t)
    out=[]
    while len(out)<n:
        check(d.year in (2026,2027),'交易日曆超出範圍')
        if d.weekday()<5 and d.isoformat() not in CLOSED:out.append(d.isoformat())
        d-=timedelta(days=1)
    return out[::-1]
def query(rows,t):
    ids=[x['code'] for x in rows if x['strong'] and x['score']>=2]
    check(window(t,1)==[t],'非交易日')
    if not ids:return ''
    return ("SELECT json_group_array(json_array(trade_date,stock_id,close,high,low,volume,reference_price)) AS bars3f FROM daily_prices WHERE market='TWSE' AND trade_date BETWEEN '%s' AND '%s' AND stock_id IN (%s)"%(window(t,26)[0],t,','.join("'%s'"%x for x in ids)))
def study(rows,t,raw,latest):
    pool=[x for x in rows if x['strong'] and x['score']>=2]
    if not pool:return []
    days=window(t,26)
    bars=defaultdict(dict)
    for day,i,*v in raw:
        check(day in days and day not in bars[i],'日期超前、缺口或重複')
        check(len(v)==5 and all(type(z) in (int,float) and 0<z<float('inf') for z in v),'缺行情或參考價')
        check(v[2]<=v[0]<=v[1],'高低價錯誤')
        bars[i][day]=v
    a=[]
    for x in pool:
        i=x['code']
        info=calc(i,t,bars,days)
        check(info and bars[i][t][3]==latest[i] and all(abs(info[k]-float(x[k]))<1e-6 for k in ('price','ma5','ma20','ratio','high')),i+' 缺26期或行情不符')
        a.append(dict(code=i,kind=info['typ'],sd=info['sd'],risk=float(x['risk']),r1=x['rank']))
    for r in a:
        r['risk_order']=mean(1+sum(y[k]<r[k] for y in a)+(sum(y[k]==r[k] for y in a)-1)/2 for k in ('risk','sd'))
    for j,r in enumerate(sorted(a,key=lambda x:(70*x['r1']+30*x['risk_order'],x['r1'])),1):r['w30']=j
    return a
def digest(x):
    return hashlib.sha256(json.dumps(x,sort_keys=True,ensure_ascii=False,allow_nan=False).encode()).hexdigest()
def build(folder,t):
    rows,key=inputs(folder,t)
    check(window(t,1)==[t],'非交易日')
    b=load(Path(folder)/'TWSE-compact.json')
    rec={'version':'3F.1','key':key,'created':datetime.now(TZ).isoformat(),
         'coverage':len(rows),'r1':[x['code'] for x in rows if x['strong'] and x['score']>=2],
         'checked':[[x['code'],x['score'],x['reason']] for x in rows]}
    try:
        raw=json.loads((Path(folder)/'bars.json').read_text()) if rec['r1'] else []
        check(isinstance(raw,list),'歷史格式錯誤')
        rec['study']=study(rows,t,raw,{x['stock_id']:x['volume'] for x in b['candidates']})
        rec['w30']=[x['code'] for x in sorted(rec['study'],key=lambda x:x['w30'])]
        rec['status']='READY'
    except (ValueError,OSError,TypeError,KeyError,ArithmeticError) as e:
        rec.update(status='R1_ONLY',reason=str(e))
    rec['checksum']=digest(rec)
    return rec
def verify(cache,folder,t,target,now,read_at):
    check(cache['version']=='3F.1' and cache['checksum']==digest({k:v for k,v in cache.items() if k!='checksum'}),'快取異常')
    check(window(target,2)==[t,target],'非前一交易日')
    check(read_at.tzinfo and datetime.fromisoformat(cache['created'])<=read_at<=now,'取數時間無效')
    a,key=inputs(folder,t)
    gate(cache['key'],key,read_at.astimezone(TZ),target)
    gate(cache['key'],key,now.astimezone(TZ),target)
    check(cache['coverage']==len(a) and cache['r1']==[x['code'] for x in a if x['strong'] and x['score']>=2],'名單不符')
    return cache['status']
if __name__=='__main__':
    op,t=sys.argv[1:3]
    if op=='query':print(query(inputs('.',t)[0],t))
    elif op=='night':
        rec=build('.',t)
        with open('research_'+t+'.json','x',encoding='utf8') as f:json.dump(rec,f,ensure_ascii=False,allow_nan=False)
        print(rec['status'],rec['coverage'],len(rec['r1']),rec.get('reason',''))
    elif op=='verify':
        cache=json.loads(Path('research_'+t+'.json').read_text())
        print(verify(cache,'fresh',t,sys.argv[3],datetime.now(TZ),datetime.fromisoformat(sys.argv[4])))
    else:raise ValueError('query/night/verify')
