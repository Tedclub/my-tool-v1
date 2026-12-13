import { tradingWindow, expectedTradeDate } from "./trading-calendar.js";
import { snapshotHash, snapshotMetadata } from "./scanner-read.js";

export async function retrySource(label, load, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { return await load(); }
    catch (error) {
      const reason = /^(TWSE HTTP [0-9]{3}|TWSE_[A-Z_]+)$/.test(error.message)
        ? error.message : error.name === "SyntaxError" ? "INVALID_JSON" : "NETWORK_OR_TIMEOUT";
      console.warn(JSON.stringify({ event: "TWSE_SOURCE_FAILED", label, attempt, reason }));
      if (attempt === 3 || /^TWSE HTTP 4(?!08|29)/.test(reason)) throw new Error(label + ": " + reason);
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

export function validateDay(day, data, baseline) {
  const rows = data.prices;
  if (data.index?.trade_date !== day || !(data.index.close > 0)) throw Error("TWSE_INDEX_INVALID");
  // Guard against an empty or grossly truncated market report, not a stock selection threshold.
  if (!baseline || rows.length < baseline * 0.95 || rows.length > baseline * 1.05 ||
      new Set(rows.map(r => r.stock_id)).size !== rows.length) throw Error("TWSE_COUNT_INVALID");
  if (rows.some(r => r.market !== "TWSE" || r.trade_date !== day || !r.stock_name ||
      !(r.low > 0 && r.low <= Math.min(r.open, r.close) && r.high >= Math.max(r.open, r.close)) ||
      !Number.isSafeInteger(r.volume) || r.volume < 0 || !(r.reference_price > 0) ||
      !Number.isFinite(r.amount) || r.amount < 0)) throw Error("TWSE_FIELDS_INVALID");
  return data;
}

export async function auditWindow(db, day) {
  const days = tradingWindow(day);
  if (days.length !== 30 || days[0] !== day) throw Error("TWSE_CALENDAR_UNCOVERED");
  const start = days.at(-1);
  const { results } = await db.prepare(`
    WITH p AS (SELECT trade_date, count(*) AS n, count(reference_price) AS refs
      FROM daily_prices WHERE market='TWSE' AND trade_date BETWEEN ? AND ? GROUP BY trade_date),
    i AS (SELECT trade_date, close FROM market_indices WHERE market='TWSE' AND trade_date BETWEEN ? AND ?),
    b AS (SELECT * FROM backfill_progress WHERE trade_date BETWEEN ? AND ?),
    d AS (SELECT trade_date FROM p UNION SELECT trade_date FROM i UNION SELECT trade_date FROM b)
    SELECT d.trade_date, p.n, p.refs, i.close, b.twse_rows, b.twse_adjusted, b.twse_index
    FROM d LEFT JOIN p USING(trade_date) LEFT JOIN i USING(trade_date) LEFT JOIN b USING(trade_date)
  `).bind(start, day, start, day, start, day).all();
  const byDay = new Map(results.map(r => [r.trade_date,r]));
  const counts = results.map(r => r.n).filter(n => n > 0).sort((a,b) => a-b);
  const baseline = counts[Math.floor(counts.length / 2)];
  const missing = days.filter(d => !byDay.has(d));
  const invalid = results.filter(r => !days.includes(r.trade_date) || !(r.close > 0) ||
    !(r.n >= baseline * 0.95 && r.n <= baseline * 1.05) || r.refs !== r.n ||
    r.twse_rows !== r.n || r.twse_index !== 1 || r.twse_adjusted !== 1).map(r => r.trade_date);
  return { history_complete: !missing.length && !invalid.length, expected_trading_days: days.length,
    actual_trading_days: days.filter(d => byDay.get(d)?.n > 0).length,
    index_history_complete: days.every(d => byDay.get(d)?.close > 0),
    missing_trade_dates: missing, invalid_trade_dates: invalid, baseline };
}

// One D1 transaction per day. Inserts only, so races cannot overwrite existing quotes.
async function addDay(db, day, { prices, index }) {
  const statements = [];
  for (let i = 0; i < prices.length; i += 200) {
    const rows = prices.slice(i, i + 200).map(r => [r.stock_id, r.stock_name, r.open, r.high,
      r.low, r.close, r.volume, r.amount, r.transactions, r.reference_price, r.last_ask_price,
      r.last_ask_volume, r.is_restricted]);
    statements.push(db.prepare(`INSERT INTO daily_prices
      (market,trade_date,stock_id,stock_name,open,high,low,close,volume,amount,transactions,
       reference_price,last_ask_price,last_ask_volume,is_restricted)
      SELECT 'TWSE', ?, ${rows[0].map((_,j) => "json_extract(value,'$["+j+"]')").join(",")}
      FROM json_each(?)`).bind(day, JSON.stringify(rows)));
  }
  statements.push(db.prepare("INSERT INTO market_indices(market,trade_date,index_name,close) VALUES ('TWSE',?,?,?)")
    .bind(day,index.index_name,index.close));
  statements.push(db.prepare("INSERT INTO backfill_progress(trade_date,twse_rows,twse_adjusted,twse_index) VALUES (?,?,1,1)")
    .bind(day,prices.length));
  await db.batch(statements);
}

export async function guardedUpdate(env, day, { fetchDay, restrictions, rebuild, read }, now = new Date()) {
  if (!tradingWindow(day,1).length) throw Error("TWSE_CALENDAR_UNCOVERED");
  if (tradingWindow(day,1)[0] !== day) return {ok:true, trading_day:false, trade_date:day};
  if (day !== expectedTradeDate(now)) throw Error("TWSE_NOT_DUE");
  const db = env.DB;
  const audit = await auditWindow(db, day);
  const gaps = audit.missing_trade_dates.filter(d => d !== day);
  if (!audit.baseline || audit.invalid_trade_dates.length || gaps.length > 1) {
    console.warn(JSON.stringify({event:"TWSE_HISTORY_BLOCKED",...audit}));
    throw Error("TWSE_HISTORY_REVIEW_REQUIRED");
  }
  const previous = await db.prepare("SELECT * FROM twse_scan_runs WHERE trade_date=?").bind(day).first();
  if (previous?.completed_at && audit.history_complete) {
    const base = await (await read(env)).json();
    if (base.scan_date !== day || await snapshotHash(base) !== previous.snapshot_hash)
      throw Error("TWSE_COMPLETED_SNAPSHOT_CHANGED");
    return {ok:true,trade_date:day,scanner_rows:previous.scanner_rows,reused:true};
  }
  if (!audit.missing_trade_dates.includes(day) && !previous) throw Error("TWSE_EXISTING_DAY_REVIEW_REQUIRED");
  const id = crypto.randomUUID();
  const start = new Date().toISOString();
  const lock = await db.prepare(`INSERT INTO twse_scan_runs(trade_date,run_id,started_at,repaired_date)
    VALUES(?,?,?,?) ON CONFLICT(trade_date) DO UPDATE SET run_id=excluded.run_id,
    started_at=excluded.started_at, repaired_date=excluded.repaired_date,
    completed_at=NULL,snapshot_hash=NULL,scanner_rows=NULL
    WHERE twse_scan_runs.completed_at IS NULL AND twse_scan_runs.started_at < ?`)
    .bind(day,id,start,gaps[0] ?? null,new Date(Date.now()-20*60000).toISOString()).run();
  if (lock.meta.changes !== 1) throw Error("TWSE_RUN_LOCKED");
  for (const d of audit.missing_trade_dates.slice().reverse()) {
    // Historical rows contribute prices only. Do not apply today's restriction list to past dates.
    const codes = d === day ? await retrySource("RESTRICTIONS",restrictions) : new Set();
    const report = await retrySource(d,async () => validateDay(d,await fetchDay(d,codes),audit.baseline));
    await addDay(db,d,report);
  }
  if (!(await auditWindow(db,day)).history_complete) throw Error("TWSE_READBACK_FAILED");
  const rows = await rebuild(env,day);
  const base = await (await read(env)).json();
  const meta = await snapshotMetadata(base,now,["TWSE"]);
  if (!rows || !meta.fresh || base.scan_date !== day || !base.market_data_complete ||
      base.truncated !== false || meta.markets.TWSE.checks.scanner_rows !== rows ||
      meta.warnings.some(w => w !== "SCAN_COMPLETION_UNVERIFIED")) throw Error("TWSE_SCAN_NOT_VERIFIED");
  const done = await db.prepare(`UPDATE twse_scan_runs SET completed_at=?,snapshot_hash=?,scanner_rows=?
    WHERE trade_date=? AND run_id=? AND completed_at IS NULL`)
    .bind(new Date().toISOString(),meta.snapshot_hash,rows,day,id).run();
  if (done.meta.changes !== 1) throw Error("TWSE_COMPLETION_CONFLICT");
  return {ok:true,trade_date:day,scanner_rows:rows,run_id:id,repaired_date:gaps[0] ?? null};
}

export async function guardedRead(env, loader) {
  const response = await loader(env);
  if (!response.ok || env.TWSE_HISTORY_GUARD !== "true") return response;
  const base = await response.json();
  if (!base.scan_date) return Response.json(base);
  const audit = await auditWindow(env.DB,base.scan_date);
  const run = await env.DB.prepare("SELECT * FROM twse_scan_runs WHERE trade_date=?").bind(base.scan_date).first();
  Object.assign(base,audit);
  if (!audit.history_complete) base.warnings.push("TWSE_HISTORY_INCOMPLETE");
  if (run) {
    base.scan_run_id = run.run_id;
    if (!run.completed_at || run.snapshot_hash !== await snapshotHash(base)) base.warnings.push("TWSE_RUN_UNVERIFIED");
    else if (audit.history_complete) {
      base.scan_completed_at = run.completed_at;
      base.quality.scan_completion_verified = true;
      base.warnings = base.warnings.filter(w => w !== "SCAN_COMPLETION_UNVERIFIED");
    }
  }
  if (!audit.history_complete || base.warnings.includes("TWSE_RUN_UNVERIFIED")) {
    base.market_data_complete = base.quality.market_data_complete = false;
    base.quality.completeness_by_market.TWSE = false;
  }
  base.quality.warnings = base.warnings;
  return Response.json(base);
}
