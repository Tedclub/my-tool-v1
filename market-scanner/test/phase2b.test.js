import test, {mock} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {DatabaseSync} from "node:sqlite";
import worker from "../src/index.js";
import {tradingWindow,expectedTradeDate} from "../src/trading-calendar.js";
import {auditWindow,retrySource,validateDay} from "../src/history-guard.js";
import {buildStaticSnapshot,validateStaticSnapshot} from "../src/static-snapshot.js";

const day="2026-12-11", gap="2026-12-01", windowDays=tradingWindow(day);
mock.timers.enable({apis:["Date"],now:new Date(day+"T09:01Z")});
export function localDB() {
  const db=new DatabaseSync(":memory:");
  for(const f of fs.readdirSync(new URL("../migrations/",import.meta.url)).sort())
    db.exec(fs.readFileSync(new URL("../migrations/"+f,import.meta.url),"utf8"));
  function prepare(sql,args=[]) {
    const cmd=db.prepare(sql);
    return {bind:(...a)=>prepare(sql,a), first:async()=>cmd.get(...args),all:async()=>({results:cmd.all(...args)}),
      exec:()=>({success:true,meta:cmd.run(...args)}),async run(){return this.exec()}};
  }
  return {db,DB:{prepare,async batch(stmts){
    db.exec("BEGIN");
    try { const out=stmts.map(s=>s.exec());db.exec("COMMIT");return out; }
    catch(e){db.exec("ROLLBACK");throw e;}
  }}, TWSE_HISTORY_GUARD:"true"};
}
function seed() {
  const env=localDB();
  for(const [j,d] of windowDays.entries()){
    if(d===day||d===gap)continue;
    env.db.prepare("INSERT INTO daily_prices (market,stock_id,stock_name,trade_date,open,high,low,close,volume,amount,reference_price) VALUES ('TWSE','2330','sample',?,?,?,?,?,1000000,100000000,?)")
      .run(d,100-j,101-j,99-j,100-j,99-j);
    env.db.prepare("INSERT INTO market_indices VALUES ('TWSE',?,'index',10000)").run(d);
    env.db.prepare("INSERT INTO backfill_progress(trade_date,twse_rows,twse_index,twse_adjusted) VALUES (?,1,1,1)").run(d);
  }
  return env;
}
function source(url,amount=100000000) {
  const date=new URL(url).searchParams.get("date");
  if(!date) return Response.json([]);
  const c=date==="20261201"?92:100;
  return Response.json({date,stat:"OK",tables:[
    {fields:["指數","收盤指數"],data:[["發行量加權股價指數",10000]]},
    {fields:["證券代號","證券名稱","開盤價","最高價","最低價","收盤價","成交股數","成交金額","成交筆數","漲跌(+/-)","漲跌價差","最後揭示賣價","最後揭示賣量"],
    data:[["2330","sample",c,c+1,c-1,c,1000000,amount,1000,"+",1,c+1,10]]}
  ]});
}
const run=env=>worker.scheduled({cron:"0 9 * * *"},env,{});
const read=(env,path="latest")=>worker.fetch(new Request("https://example.invalid/api/v2/scanner/"+path),env);
test("2027 rollover, Lunar New Year, observed holidays and uncovered year",()=>{
  for(const [d,expected] of [["2027-01-04T00:50","2026-12-31"],["2027-01-04T09:00","2027-01-04"],
    ["2027-02-11T00:50","2027-02-01"],["2027-02-11T09:00","2027-02-11"],
    ["2027-04-07T00:50","2027-04-02"],["2027-12-31T09:00","2027-12-30"],["2028-01-04T09:00",null]])
    assert.equal(expectedTradeDate(new Date(d+"Z")),expected);
  assert.equal(tradingWindow("2027-01-04").length,30);
});
test("three attempts, bounded backoff; do not retry 404",async()=>{
  let calls=0, delays=[];
  assert.equal(await retrySource("test",async()=>{if(++calls<3)throw Error("TWSE HTTP 503");return 7},n=>delays.push(n)),7);
  assert.deepEqual(delays,[1000,2000]);
  calls=0;
  await assert.rejects(retrySource("test",async()=>{calls++;throw Error("TWSE HTTP 404")},()=>{}));assert.equal(calls,1);
  calls=0;
  await assert.rejects(retrySource("test",async()=>{calls++;throw new SyntaxError()},()=>{}));assert.equal(calls,3);
});
test("entire missing day, marker, hash, repeat, partial history and 409",async t=>{
  let env=seed(), urls=[];t.mock.method(globalThis,"fetch",async url=>{urls.push(url);return source(url)});
  assert.deepEqual((await auditWindow(env.DB,day)).missing_trade_dates,[day,gap]);
  await run(env);
  let body=await (await read(env)).json();
  assert.equal(body.fresh,true);assert.equal(body.quality.scan_completion_verified,true);
  assert.equal(body.candidates.length,1);assert.equal(body.candidates[0].ma20,90.5);
  assert.equal(body.history_complete,true);assert.equal(body.actual_trading_days,30);
  assert.equal((await buildStaticSnapshot(body)).manifest.scan_run_id,body.scan_run_id);
  assert.equal(urls.length,4);await run(env);assert.equal(urls.length,4);
  env.db.exec("DELETE FROM market_indices WHERE trade_date='2026-12-01'");
  body=await (await read(env)).json();
  assert.equal(body.fresh,false);assert.equal(body.index_history_complete,false);
  await assert.rejects(buildStaticSnapshot(body));
  assert.equal((await read(env,"candidates?market=TWSE&scan_date="+day)).status,409);
  await assert.rejects(run(env),/REVIEW_REQUIRED/);
});
test("zero candidates can be published after a verified scan",async t=>{
  const env=seed();t.mock.method(globalThis,"fetch",async url=>source(url,100));
  await run(env);const body=await (await read(env)).json();
  assert.equal(body.candidate_count,0);assert.equal(body.fresh,true);
  assert.equal((await buildStaticSnapshot(body)).compact.returned_count,0);
});
test("null risk, bad price, unexpected mutation block published output",async t=>{
  const env=seed();t.mock.method(globalThis,"fetch",async url=>source(url));await run(env);
  const b=await buildStaticSnapshot(await (await read(env)).json());
  for(const [k,v] of [["risk_percent",null],["r5",null],["close",-1],["rs_rank",101]]){
    const c=structuredClone(b.compact);c.candidates[0][k]=v;
    assert.equal(validateStaticSnapshot(b.manifest,b.summary,c).ok,false);
  }
  env.db.exec("UPDATE scanner_results SET rs_rank=90");
  assert.equal((await (await read(env)).json()).fresh,false);
});
test("partial day or multiple gaps cannot overwrite data",async()=>{
  const env=seed();env.db.exec("DELETE FROM backfill_progress WHERE trade_date='2026-11-30'");
  await assert.rejects(run(env),/REVIEW_REQUIRED/);
  env.db.exec("DELETE FROM daily_prices WHERE trade_date='2026-11-30';DELETE FROM market_indices WHERE trade_date='2026-11-30'");
  await assert.rejects(run(env),/REVIEW_REQUIRED/);
  assert.equal(env.db.prepare("SELECT count(*) n FROM twse_scan_runs").get().n,0);
});
test("bad response, empty market, duplicate rows and invalid OHLC fail",()=>{
  const row={stock_id:"2330",stock_name:"sample",market:"TWSE",trade_date:day,low:2,open:3,high:4,close:3,volume:1,amount:3,reference_price:3};
  const index={trade_date:day,close:10000};
  for(const prices of [[],[row,row],[{...row,high:1}],[{...row,trade_date:gap}]])
    assert.throws(()=>validateDay(day,{index,prices},prices.length||1));
  assert.throws(()=>validateDay(day,{index,prices:[row]},1000));
});
test("incomplete D1 batch is rolled back, no false proof",async t=>{
  const env=seed();t.mock.method(globalThis,"fetch",async url=>source(url));
  env.db.exec("CREATE TRIGGER failindex BEFORE INSERT ON market_indices BEGIN SELECT RAISE(ABORT,'injected'); END");
  await assert.rejects(run(env),/injected/);
  assert.equal(env.db.prepare("SELECT count(*) n FROM daily_prices WHERE trade_date=?").get(gap).n,0);
  assert.equal(env.db.prepare("SELECT completed_at FROM twse_scan_runs").get().completed_at,null);
});
test("scheduled retry discards wrong-date quotes before backfill",async t=>{
  const env=seed();
  let requests=0;
  t.mock.method(globalThis,"fetch",async url=>{
    if(new URL(url).searchParams.get("date")==="20261201" && ++requests===1)
      return source(url.replace("20261201","20261130"));
    return source(url);
  });
  await run(env);
  assert.equal(requests,2);
  assert.equal(env.db.prepare("SELECT close FROM daily_prices WHERE trade_date=?").get(gap).close,92);
  assert.equal((await (await read(env)).json()).quality.scan_completion_verified,true);
});
