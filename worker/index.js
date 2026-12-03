/**
 * 业务 DataAgent · Cloudflare Worker
 *
 * 绑定：D1(DB) / Workers AI(AI) / R2(R2，原始层落地物，可选)
 * 指标口径来自 metrics.json（由 export_metrics.py 从 metrics.py 导出，单一真源）。
 *
 * 链路：自然语言 → Workers AI 生成候选 SQL（失败回退语义层路由）
 *      → Gate1 静态白名单 → Gate2 表/字段校验 → 只读查询 D1
 *      → Gate3 结果量级校验 → Gate4 三裁判(fail-closed) → 结论
 * 任何一道拦截都写入 D1 的 blocked_queries 审计表。
 *
 * 安全边界：用户传入的是「自然语言」而非 SQL，注入面在 LLM 输出侧，
 * 四道闸防的就是模型臆造/越权 SQL；D1 侧建议再按 README 做读写库分离。
 */
import SPEC from './metrics.json';

const M = Object.fromEntries(SPEC.metrics.map(m => [m.key, m]));
const ALLOWED = new Set(SPEC.allowed_tables);
const RATE_KEYS = new Set(['retention_7d', 'retention_1d', 'repurchase_rate', 'order_cvr', 'pay_cvr']);
const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|reindex|vacuum|replace|trigger|load_extension|writefile|readfile)\b/i;

// ---------- 语义层（与 Python 侧同一套口径） ----------
function resolveMetric(q) {
  let best = null, bestLen = -1;
  for (const m of SPEC.metrics) {
    for (const kw of m.keywords) {
      if (q.toLowerCase().includes(kw.toLowerCase()) && kw.length > bestLen) {
        best = m; bestLen = kw.length;
      }
    }
  }
  return best;
}

function resolveRegion(q) {
  return SPEC.regions.find(r => q.includes(r)) || 'ALL';
}

function resolveTime(q, anchor) {
  const a = new Date(anchor + 'T00:00:00Z');
  const iso = d => d.toISOString().slice(0, 10);
  const shift = n => { const d = new Date(a); d.setUTCDate(d.getUTCDate() + n); return d; };
  const wd = (a.getUTCDay() + 6) % 7;                 // 周一=0
  const mon = shift(-wd);
  if (q.includes('上上周')) return { start: iso(shift(-wd - 14)), end: iso(shift(-wd - 8)), note: '上上周（完整周）' };
  if (q.includes('上周'))   return { start: iso(shift(-wd - 7)),  end: iso(shift(-wd - 1)),  note: '上周（完整周）' };
  if (q.includes('本周'))   return { start: iso(mon),              end: anchor,               note: '本周（周一至今日）' };
  if (q.includes('昨日') || q.includes('昨天')) return { start: iso(shift(-1)), end: iso(shift(-1)), note: '昨日' };
  if (q.includes('近30天') || q.includes('最近一个月')) return { start: iso(shift(-29)), end: anchor, note: '近 30 天滚动窗口' };
  if (q.includes('本月'))   return { start: anchor.slice(0, 8) + '01', end: anchor, note: '本自然月' };
  if (q.includes('近7天') || q.includes('最近一周') || q.includes('近一周'))
    return { start: iso(shift(-6)), end: anchor, note: '近 7 天滚动窗口' };
  if (q.includes('近两周') || q.includes('过去两周') || q.includes('最近两周'))
    return { start: iso(shift(-13)), end: anchor, note: '近 14 天滚动窗口' };
  if (q.includes('前天')) return { start: iso(shift(-2)), end: iso(shift(-2)), note: '前天' };
  if (q.includes('上个月') || q.includes('上月')) {
    const first = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), 1));
    const last = new Date(first); last.setUTCDate(last.getUTCDate() - 1);
    const start = new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), 1));
    return { start: iso(start), end: iso(last), note: '上自然月' };
  }
  const mm = q.match(/(\d{1,2})\s*月/);
  if (mm) {
    const mth = Number(mm[1]);
    if (mth >= 1 && mth <= 12) {
      const y = mth <= a.getUTCMonth() + 1 ? a.getUTCFullYear() : a.getUTCFullYear() - 1;
      const start = new Date(Date.UTC(y, mth - 1, 1));
      const nxt = new Date(Date.UTC(y + (mth === 12 ? 1 : 0), mth === 12 ? 0 : mth, 1));
      let end = new Date(nxt); end.setUTCDate(end.getUTCDate() - 1);
      if (iso(end) > anchor) end = a;
      return { start: iso(start), end: iso(end), note: `${y} 年 ${mth} 月` };
    }
  }
  const mn = q.match(/(?:过去|前|最近|近)\s*(\d+)\s*天/);
  if (mn) {
    const n = Math.max(1, Math.min(90, Number(mn[1])));
    return { start: iso(shift(-(n - 1))), end: anchor, note: `过去 ${n} 天` };
  }
  return { start: iso(shift(-6)), end: anchor, note: '默认近 7 天滚动窗口' };
}

function semanticRoute(q, anchor) {
  const m = resolveMetric(q);
  if (!m) throw new Error('未识别到指标，语义层无对应口径（拒绝臆造 SQL）');
  const t = resolveTime(q, anchor);
  const note = m.key === 'repurchase_rate' ? '全周期口径（该指标不按时间窗切分）' : t.note;
  return {
    sql: m.sql, metric_key: m.key, source: 'semantic-route', note,
    params: { start: t.start, end: t.end, region: resolveRegion(q) },
    reasoning: `命中指标口径 ${m.key}(${m.name})；仅注入该指标的 schema 片段（pcache 命中）`,
  };
}

function semanticContext() {
  const lines = ['可用指标口径（只能使用以下视图与字段，禁止臆造表/字段）：'];
  for (const m of SPEC.metrics) lines.push(`- ${m.key} | ${m.name} | ${m.desc} | 维度:${m.dims.join(',')}`);
  lines.push(`可查询视图：${SPEC.allowed_tables.join(', ')}`);
  lines.push('参数：:start :end 为 YYYY-MM-DD，:region 为区域名或 ALL。');
  lines.push('约束：只允许单条 SELECT/WITH；禁止 SELECT *；必须自带 LIMIT 或聚合。');
  return lines.join('\n');
}

async function generateCandidate(env, q, anchor) {
  if (!env.AI) return semanticRoute(q, anchor);
  const t = resolveTime(q, anchor);
  const hitMetric = resolveMetric(q);
  const fewshot = hitMetric
    ? `\n参考实现（该指标的标准口径 SQL：方言、字段、参数占位符必须严格对齐；可按问题微调 WHERE，但禁止引入新表/新字段）：\n${hitMetric.sql}\n`
    : '';
  const sys = [
    '你是 Text-to-SQL 生成器。严格依据给定口径输出 JSON，不要输出其它文字。',
    '格式：{"sql":"...","params":{"start":"YYYY-MM-DD","end":"YYYY-MM-DD","region":"..."},"metric_key":"..."}',
    '只允许单条 SELECT/WITH，禁止 SELECT *，必须参数化，禁止臆造表或字段。',
    '必须用 SQLite 方言：日期差用 julianday(a)-julianday(b)，取整用 CAST/ROUND；禁止 DATEDIFF/TIMESTAMPDIFF/IFNULL 之外的 MySQL/其他方言函数。',
    '', semanticContext(), fewshot, '',
    `时间参考：今天=${anchor}，${t.note} => start=${t.start}, end=${t.end}。区域=${resolveRegion(q)}。`,
  ].join('\n');
  const model = env.LLM_MODEL || '@cf/meta/llama-3.1-8b-instruct';
  const resp = await env.AI.run(model, {
    messages: [{ role: 'system', content: sys }, { role: 'user', content: q }],
    max_tokens: 512,
  });
  let text = typeof resp === 'string' ? resp : (resp.response || resp.text || resp.result?.response || JSON.stringify(resp));
  if (typeof text !== 'string') text = JSON.stringify(text);
  const hit = text.match(/\{[\s\S]*\}/);
  if (!hit) throw new Error('模型输出未包含 JSON');
  const obj = JSON.parse(hit[0]);
  return {
    sql: obj.sql, params: obj.params, metric_key: obj.metric_key,
    source: `workers-ai:${model}`, note: t.note,
    reasoning: `${model} 生成，上下文为 semanticContext() 缓存片段`,
  };
}

// ---------- 组合意图编译：排行 / 多区域对比 / 趋势（非预设问题） ----------
const RANK_WORDS = ['各区域', '所有区域', '每个区域', '排名', '排行', 'top', '最高', '最大',
                    '最好', '哪个区域', '谁最', '分布', '对比一下', '比较一下'];
const COMPARE_WORDS = ['和', '跟', '与', 'vs', '对比', '相比', '哪个高', '谁更', '差多少'];
const TREND_WORDS = ['趋势', '走势', '变化', '每天', '逐日', '这几天', '波动', '涨了', '跌了'];

function detectCompose(q, anchor) {
  const m = resolveMetric(q);
  if (!m || SPEC.compose_exclude.includes(m.key) || !m.source_view) return null;
  const ql = q.toLowerCase();
  const regions = SPEC.regions.filter(r => q.includes(r));
  let kind = null;
  if (TREND_WORDS.some(w => ql.includes(w)) && m.date_col) kind = 'trend';
  else if (regions.length >= 2 && COMPARE_WORDS.some(w => ql.includes(w))) kind = 'compare';
  else if (RANK_WORDS.some(w => ql.includes(w))) kind = 'rank';
  if (!kind) return null;
  const t = resolveTime(q, anchor);
  return { kind, m, regions, note: t.note, start: t.start, end: t.end };
}

function buildComposeSql(c) {
  const f = c.m.value_field;
  const where = c.m.date_col ? `WHERE ${c.m.date_col} BETWEEN :start AND :end` : '';
  const sql = c.kind === 'trend'
    ? `SELECT ${c.m.date_col} AS dt, ${c.m.agg_expr} AS ${f} FROM ${c.m.source_view} ${where} GROUP BY ${c.m.date_col} ORDER BY dt LIMIT 200`
    : `SELECT region, ${c.m.agg_expr} AS ${f} FROM ${c.m.source_view} ${where} GROUP BY region ORDER BY ${f} DESC LIMIT 20`;
  return {
    sql: sql.replace(/\s+/g, ' ').trim(),
    params: c.m.date_col ? { start: c.start, end: c.end } : {},
  };
}

function composeConclusion(c, rows) {
  const f = c.m.value_field, isRate = RATE_KEYS.has(c.m.key);
  const fmt = v => isRate ? `${Math.round(v * 10000) / 100}%` : `${Math.round(v * 100) / 100}`;
  if (c.kind === 'trend') {
    const a = rows[0], b = rows[rows.length - 1], d = b[f] - a[f];
    const word = d > 0 ? '上升' : (d < 0 ? '下降' : '持平');
    return `【${c.m.name}趋势】${c.note}，共 ${rows.length} 天：${a.dt} 为 ${fmt(a[f])}，${b.dt} 为 ${fmt(b[f])}，整体${word} ${fmt(Math.abs(d))}。（口径：${c.m.desc}）`;
  }
  const ordered = [...rows].sort((x, y) => y[f] - x[f]);
  const top = ordered[0], bot = ordered[ordered.length - 1];
  let s = `【${c.m.name}区域排行】${c.note}，共 ${rows.length} 个区域：最高 ${top.region}，为 ${fmt(top[f])}；最低 ${bot.region}，为 ${fmt(bot[f])}。`;
  if (c.kind === 'compare' && c.regions.length >= 2) {
    const lk = Object.fromEntries(rows.map(r => [r.region, r[f]]));
    const [a, b] = c.regions;
    if (lk[a] !== undefined && lk[b] !== undefined) {
      const d = lk[a] - lk[b];
      const lead = d > 0 ? a : (d < 0 ? b : '两者');
      const df = isRate ? `${Math.round(Math.abs(d) * 10000) / 100}pp` : `${Math.round(Math.abs(d) * 100) / 100}`;
      s += ` 对比结果：${a} 为 ${fmt(lk[a])}，${b} 为 ${fmt(lk[b])}，${lead}${d ? '领先' : '持平'} ${df}。`;
    }
  }
  return s + `（口径：${c.m.desc}）`;
}

// 自修复：闸门拒绝 AI 候选后，把报错喂回模型重生成一次（self-correction 循环）
// 修不好仍走语义层降级——fail-closed 不变，只是给模型一次改错机会
async function repairCandidate(env, q, cand, gateReason, anchor) {
  if (!env.AI) return null;
  const model = env.LLM_MODEL || '@cf/meta/llama-3.1-8b-instruct-fp8-fast';
  const sys = [
    '你是 SQL 修复器。此前生成的候选 SQL 被治理闸门拒绝，请依据报错修复。',
    '输出与原格式一致的 JSON：{"sql":"...","params":{...},"metric_key":"..."}（metric_key 保持不变）。',
    '必须用 SQLite 方言（日期差用 julianday()）；字段/表只能来自原 SQL 或报错提示；只允许单条 SELECT/WITH。',
  ].join('\n');
  const user = `原问题：${q}\n被拒 SQL：${cand.sql}\n拒绝原因：${gateReason}\n请修复并输出 JSON。`;
  const resp = await env.AI.run(model, {
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    max_tokens: 768,
  });
  let text = typeof resp === 'string' ? resp : (resp.response || resp.text || resp.result?.response || JSON.stringify(resp));
  if (typeof text !== 'string') text = JSON.stringify(text);
  const hit = text.match(/\{[\s\S]*\}/);
  if (!hit) throw new Error('修复输出未包含 JSON');
  const obj = JSON.parse(hit[0]);
  return {
    sql: obj.sql, params: obj.params, metric_key: obj.metric_key || cand.metric_key,
    source: `workers-ai:${model}:repaired`, note: cand.note,
    reasoning: `${model} 自修复重生成（上次被拒：${String(gateReason).slice(0, 60)}）`,
  };
}

// D1 的 bind 是位置参数，把 :name 占位符按出现顺序转成 ? 并收集值
function toPositional(sql, params) {
  const values = [];
  const q = sql.replace(/:([a-zA-Z_]\w*)/g, (_, k) => {
    if (!(k in params)) throw new Error('未知参数 ' + k);
    values.push(params[k]);
    return '?';
  });
  return { sql: q, values };
}

// ---------- 四道闸 ----------
function gate1(sql) {
  if (/\/\*|--|#/.test(sql)) return [false, '检测到注释，拒绝（防注释绕过白名单）'];
  const s = sql.trim();
  if (!s) return [false, '空语句'];
  const hit = s.match(FORBIDDEN);
  if (hit) return [false, `命中危险关键字：${hit[0].toUpperCase()}`];
  if (!/^(select|with)\b/i.test(s)) return [false, '非 SELECT/WITH 起始，拒绝'];
  const body = s.replace(/;+\s*$/, '');
  if (body.includes(';')) return [false, '检测到多语句拼接'];
  return [true, '静态白名单通过（仅单条 SELECT/WITH）'];
}

function gate2(sql) {
  if (/select\s+\*/i.test(sql)) return [false, '禁止 SELECT * 全列扫描'];
  const tables = [...sql.matchAll(/\b(?:from|join)\s+([a-zA-Z_][a-zA-Z0-9_]*)/gi)].map(x => x[1]);
  const illegal = [...new Set(tables.filter(t => !ALLOWED.has(t)))];
  if (illegal.length) return [false, `引用了白名单外的表：${illegal.join(',')}`];
  if (!tables.length) return [false, '未识别到合法来源表'];
  const hasLimit = /\blimit\s+\d+/i.test(sql);
  const hasAgg = /\b(sum|count|avg|min|max)\s*\(/i.test(sql) || /\bgroup\s+by\b/i.test(sql);
  if (!hasLimit && !hasAgg) return [false, '缺少 LIMIT 或聚合，存在全表返回风险'];
  const lm = sql.match(/\blimit\s+(\d+)/i);
  if (lm && Number(lm[1]) > 200) return [false, 'LIMIT 超过 200 行上限'];
  return [true, `表 ${[...new Set(tables)].join(',')} 均在白名单；D1 查询只读`];
}

function gate3(rows, m) {
  if (!rows.length) return [false, '结果为空，拒绝输出结论（防把空结果编成数字）'];
  if (rows.length > m.max_rows) return [false, `返回 ${rows.length} 行，超过 ${m.max_rows} 行上限`];
  const cols = Object.keys(rows[0]);
  if (!cols.includes(m.value_field)) return [false, `结果缺少主指标列 ${m.value_field}，疑似串指标`];
  let numeric = 0;
  for (const r of rows) {
    const v = r[m.value_field];
    if (typeof v === 'number') {
      numeric++;
      if (v < m.bounds[0] || v > m.bounds[1])
        return [false, `${m.value_field}=${v} 越出口径合法区间 [${m.bounds[0]}, ${m.bounds[1]}]`];
    }
  }
  if (numeric < rows.length * 0.8) return [false, '主指标列空值率 >20%，量级异常'];
  return [true, `${rows.length} 行、${m.value_field} 全部落在 [${m.bounds[0]}, ${m.bounds[1]}]`];
}

function buildConclusion(cand, m, rows) {
  const isRate = RATE_KEYS.has(m.key);
  const region = cand.params.region || 'ALL';
  const head = `【${m.name}】${cand.note}，${region === 'ALL' ? '全区域' : region}`;
  const fmt = v => isRate ? `${Math.round(v * 10000) / 100}%` : `${Math.round(v * 100) / 100}`;
  // LLM 生成的 SQL 列别名不固定：按候选名模糊取值，取不到就优雅省略，绝不输出 undefined
  const pick = (r, names) => {
    for (const n of names) {
      if (r[n] !== undefined && r[n] !== null) return r[n];
      const k = Object.keys(r).find(k => k.toLowerCase().includes(String(n).toLowerCase()));
      if (k && r[k] !== undefined && r[k] !== null) return r[k];
    }
    return undefined;
  };
  const firstNum = r => { const k = Object.keys(r).find(k => typeof r[k] === 'number'); return k ? r[k] : undefined; };
  const valueOf = r => { let v = pick(r, [m.value_field, m.key, 'value', 'val']); if (v === undefined) v = firstNum(r); return v; };
  if (rows.length === 1 || !('dt' in rows[0] || 'cohort_dt' in rows[0])) {
    const r = rows[0];
    let extra = '';
    if (m.key === 'retention_7d') {
      const nu = pick(r, ['new_users', 'new_customers', 'cohort_users']);
      const rr = pick(r, ['retained_7d', 'retained', 'retained_users']);
      if (nu !== undefined && rr !== undefined) extra = `（观察窗已满的新客 ${nu} 人，注册后 1~7 日内回访 ${rr} 人）`;
    } else if (m.key === 'retention_1d') {
      const nu = pick(r, ['new_users', 'new_customers']);
      const rr = pick(r, ['retained_1d', 'retained']);
      if (nu !== undefined && rr !== undefined) extra = `（新客 ${nu} 人，次日回访 ${rr} 人）`;
    } else if (m.key === 'repurchase_rate') {
      const tu = pick(r, ['total_users', 'users']);
      const ru = pick(r, ['repurchase_users', 'repurchasers']);
      if (tu !== undefined && ru !== undefined) extra = `（付费用户 ${tu} 人，其中复购 ${ru} 人）`;
    }
    return `${head}：${fmt(valueOf(r))}${extra}。口径：${m.desc}`;
  }
  const r = rows[rows.length - 1];
  const dt = r.dt || r.cohort_dt;
  return `${head}：共返回 ${rows.length} 行按日/区域明细，其中 ${dt} 的${m.name}为 ${fmt(valueOf(r))}。口径：${m.desc}`;
}

function gate4(q, sql, m, rows, conclusion) {
  // A 意图一致性：独立再解析一次
  const independent = resolveMetric(q);
  const a = !!independent && independent.key === m.key;
  const reasonA = `独立意图解析=${independent ? independent.key : 'None'}，候选=${m.key} → ${a ? '一致' : '不一致'}`;
  // B 口径一致性
  const missing = m.required_tokens.filter(t => !sql.includes(t));
  const hasMain = sql.includes(m.value_field);
  const hasUnion = /\bunion\b/i.test(sql);
  const b = !missing.length && hasMain && !hasUnion;
  const reasonB = `必需片段缺失=${missing.length ? missing.join(',') : '无'}；主输出字段${m.value_field}=${hasMain ? '存在' : '缺失'}；UNION=${hasUnion ? '有' : '无'} → ${b ? '口径一致' : '口径可疑'}`;
  // C 结论一致性：先剥日期/年份，只拿主数值对账，防日期数字误撞
  let clean = conclusion.replace(/\d{4}-\d{1,2}-\d{1,2}/g, ' ').replace(/\b(?:19|20)\d{2}\b/g, ' ');
  const main = [...clean.matchAll(/(?:为|：|:)\s*(-?\d+(?:\.\d+)?)\s*%?/g)].map(x => Math.abs(Number(x[1])));
  const nums = main.length ? main : [...clean.matchAll(/-?\d+(?:\.\d+)?/g)].map(x => Math.abs(Number(x[0])));
  const vals = rows.map(r => r[m.value_field]).filter(v => typeof v === 'number').map(Math.abs);
  const matched = nums.find(n => vals.some(v => Math.abs(n - v) < 1e-6 || Math.abs(n - v * 100) < 0.011));
  const c = matched !== undefined;
  const reasonC = `主数值 ${nums.slice(0, 4)} vs 结果 ${vals.slice(0, 4)} → ${c ? `命中 ${matched}，可对账` : '全部对不上'}`;
  const judges = {
    A: `${a ? 'PASS' : 'FAIL'} | ${reasonA}`,
    B: `${b ? 'PASS' : 'FAIL'} | ${reasonB}`,
    C: `${c ? 'PASS' : 'FAIL'} | ${reasonC}`,
  };
  const votes = [a, b, c].filter(Boolean).length;
  const passed = a && b && c;   // fail-closed：全票才放行
  return [passed, judges, passed ? `三裁判 ${votes}/3 票，全票通过` : `三裁判 ${votes}/3 票，任一异议即拦截(fail-closed)`];
}

async function logBlock(env, q, sql, stage, reason, judges) {
  try {
    await env.DB.prepare(
      'INSERT INTO blocked_queries(ts,question,sql,stage,reason,judge_a,judge_b,judge_c) VALUES (?,?,?,?,?,?,?,?)'
    ).bind(new Date().toISOString(), q, sql, stage, reason,
           judges.A || '', judges.B || '', judges.C || '').run();
  } catch (_) { /* 审计日志失败不影响拦截结论 */ }
}

async function blockedTotal(env) {
  try {
    // 统一用 all() 而非 first()：D1 与各本地模拟驱动都稳定支持，少一个 API 差异点
    const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM blocked_queries').all();
    return r.results && r.results[0] ? r.results[0].n : 0;
  } catch (_) { return 0; }
}

async function handleAsk(request, env) {
  let q;
  try { q = (await request.json()).question || ''; } catch (_) { q = ''; }
  const anchor = env.ANCHOR_DATE || '2026-11-12';
  // 演示日频控：KV 计数（无 KV 绑定则跳过）。防外人刷爆 D1 免费档日额度
  if (env.RATE && q) {
    try {
      const d8 = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10); // 东八区日界
      const key = `ask:${d8}`;
      const cur = parseInt((await env.RATE.get(key)) || '0', 10);
      const lim = parseInt(env.ASK_DAILY_LIMIT || '300', 10);
      if (cur >= lim) {
        return json({ ok: false, stage: 'RateLimit', reason: `今日演示额度已用尽（${lim} 次/天），明日自动恢复`, question: q });
      }
      await env.RATE.put(key, String(cur + 1), { expirationTtl: 172800 });
    } catch (_) { /* 频控失败不拦正常提问 */ }
  }
  const comp = detectCompose(q, anchor);       // 非预设问题优先走组合意图编译
  let cand;
  if (comp) {
    const cs = buildComposeSql(comp);
    cand = {
      sql: cs.sql, params: cs.params, metric_key: comp.m.key,
      source: 'composed-sql', note: comp.note,
      reasoning: `组合意图编译 kind=${comp.kind}；聚合规格来自 metrics.json（与 Python 同源）；动态 SQL 非模板，仍完整过四道闸`,
    };
  } else {
    try {
      cand = await generateCandidate(env, q, anchor);
    } catch (e) {
      try {
        cand = semanticRoute(q, anchor);
        cand.source = 'semantic-route(fallback)';
        cand.reasoning = `Workers AI 不可用(${e.message})，回退语义层基线`;
      } catch (e2) {
        // 识别不到指标：诚实拒答，不硬猜、不编 SQL
        return json({
          ok: false, question: q, stage: '语义层路由', reason: e2.message,
          judges: {}, rows: [], conclusion: '', blocked_total: await blockedTotal(env),
        });
      }
    }
  }

  const fail = (stage, reason, judges = {}, rows = []) => ({ stage, reason, judges, rows });

  const runPipeline = async (c) => {
    const g1 = gate1(c.sql);
    if (!g1[0]) return fail('Gate1-静态白名单', g1[1]);
    const g2 = gate2(c.sql);
    if (!g2[0]) return fail('Gate2-字段表校验', g2[1]);
    const m = M[c.metric_key];
    if (!m) return fail('Gate3-量级校验', '候选指标不在语义层注册表中');
    let positional;
    try { positional = toPositional(c.sql, c.params); }
    catch (e) { return fail('Gate2-参数绑定', e.message); }
    let rows = [];
    try {
      const res = await env.DB.prepare(positional.sql).bind(...positional.values).all();
      rows = res.results || [];
    } catch (e) {
      return fail('Gate2-只读执行', `执行失败（字段臆造/参数错误）：${e.message}`);
    }
    const g3 = gate3(rows, m);
    if (!g3[0]) return fail('Gate3-量级校验', g3[1], {}, rows);
    const conclusion = comp ? composeConclusion(comp, rows) : buildConclusion(c, m, rows);
    const g4 = gate4(q, c.sql, m, rows, conclusion);
    if (!g4[0]) return fail('Gate4-三裁判', g4[2], g4[1], rows);
    return { stage: '全部通过', reason: '四道闸全部通过', judges: g4[1], rows, conclusion };
  };

  let r = await runPipeline(cand);
  // AI 候选被闸门拦下：先留痕，再降级语义层安全基线重试一次。
  // fail-closed 不放行幻觉数字，但语义层是验证过的基线，不该让整单失败。
  if (r.stage !== '全部通过' && cand.source && String(cand.source).startsWith('workers-ai')) {
    await logBlock(env, q, cand.sql, r.stage, r.reason, r.judges || {});
    // 自修复一轮：报错喂回模型重生成，修复版照样完整过四道闸
    try {
      const rep = await repairCandidate(env, q, cand, r.reason, anchor);
      if (rep && M[rep.metric_key]) {
        const r2 = await runPipeline(rep);
        if (r2.stage === '全部通过') {
          cand = rep; r = r2;
        } else {
          await logBlock(env, q, rep.sql, r2.stage, r2.reason, r2.judges || {});
        }
      }
    } catch (_) { /* 修复输出无效：保持拦截结果 */ }
    // 仍失败 → 语义层安全基线兜底（fail-closed 不变，但不断服务）
    if (r.stage !== '全部通过') {
      try {
        const sem = semanticRoute(q, anchor);
        sem.source = 'semantic-route(fallback)';
        sem.reasoning = `AI 候选修复后仍被${r.stage}拦截，降级语义层安全基线`;
        cand = sem;
        r = await runPipeline(sem);
      } catch (_) { /* 语义层不命中该指标：保持原拦截结果，诚实拒答 */ }
    }
  }
  return await reply(env, q, cand, r);
}

async function reply(env, q, cand, g) {
  const ok = g.stage === '全部通过';
  if (!ok) await logBlock(env, q, cand.sql, g.stage, g.reason, g.judges || {});
  return json({
    ok, question: q, source: cand.source, metric: cand.metric_key,
    metric_name: M[cand.metric_key] ? M[cand.metric_key].name : '?',
    sql: cand.sql.replace(/\s+/g, ' ').trim(), params: cand.params,
    reasoning: cand.reasoning, note: cand.note,
    stage: g.stage, reason: g.reason, judges: g.judges || {},
    rows: g.rows || [], conclusion: ok ? g.conclusion : '',
    blocked_total: await blockedTotal(env),
  });
}

// 安全响应头：页面统一（2026-11-21 全站保护审计补强）
const SEC_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>业务 DataAgent Demo</title>
<style>
:root{--ink:#0f172a;--muted:#64748b;--faint:#94a3b8;--line:#e2e8f0;--bg:#f8fafc;--card:#ffffff;
--accent:#4f46e5;--accent-soft:#eef2ff;--ok:#059669;--ok-soft:#ecfdf5;--no:#dc2626;--no-soft:#fef2f2}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);line-height:1.65;font-size:14px;
font-family:-apple-system,"PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:36px 20px 56px}
.badge{display:inline-block;font-size:12px;font-weight:600;color:var(--accent);background:var(--accent-soft);
border:1px solid #dfe3ff;border-radius:999px;padding:2px 12px;letter-spacing:.02em}
h1{font-size:24px;margin:10px 0 6px;font-weight:700;letter-spacing:-.01em}
.sub{color:var(--muted);font-size:13px;margin-bottom:24px}
.sub b{color:var(--ink);font-weight:600}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px;margin-bottom:16px;
box-shadow:0 1px 2px rgba(15,23,42,.04)}
.row{display:flex;gap:10px}
input{flex:1;padding:12px 14px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px;color:var(--ink);
background:#fff;outline:none;transition:border-color .15s,box-shadow .15s;min-width:0}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
button{padding:12px 26px;border:0;background:var(--accent);color:#fff;border-radius:8px;cursor:pointer;
font-size:14px;font-weight:600;transition:background .15s,opacity .15s;white-space:nowrap}
button:hover{background:#4338ca}
button:disabled{opacity:.55;cursor:not-allowed}
.spin{display:inline-block;width:13px;height:13px;border:2px solid rgba(255,255,255,.4);border-top-color:#fff;
border-radius:50%;vertical-align:-2px;margin-right:7px;animation:sp .7s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
.chips{margin:12px 0 4px;display:flex;flex-wrap:wrap;gap:8px}
.chip{border:1px solid var(--line);background:#fff;border-radius:999px;padding:5px 14px;font-size:12.5px;
cursor:pointer;color:var(--muted);transition:all .15s}
.chip:hover{border-color:var(--accent);color:var(--accent);background:var(--accent-soft)}
.stagelabel{font-size:11px;font-weight:700;letter-spacing:.08em;color:var(--faint);text-transform:uppercase;margin-bottom:8px}
.tag{display:inline-flex;align-items:center;gap:6px;padding:3px 12px;border-radius:6px;font-size:13px;font-weight:700}
.ok{color:var(--ok);background:var(--ok-soft)}
.no{color:var(--no);background:var(--no-soft)}
.meta{color:var(--muted);font-size:12.5px;margin-top:8px}
.meta i{font-style:normal;color:#cbd5e1;margin:0 6px}
pre{background:#0f172a;color:#e2e8f0;padding:14px 16px;border-radius:8px;overflow-x:auto;font-size:12.5px;
white-space:pre-wrap;word-break:break-word;line-height:1.55;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.judges{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-top:10px}
.judge{border:1px solid var(--line);border-radius:8px;padding:10px 14px;background:#fafbfc}
.judge b{display:block;font-size:12.5px;color:var(--muted);font-weight:600;margin-bottom:3px}
.judge span{font-size:13.5px;font-weight:600}
.judge.pass span{color:var(--ok)}.judge.fail span{color:var(--no)}
.conc{font-size:16px;font-weight:600;background:var(--accent-soft);border-left:3px solid var(--accent);
border-radius:0 8px 8px 0;padding:14px 18px;margin-top:8px}
table{border-collapse:collapse;width:100%;font-size:13px;margin-top:8px}
th{background:#f1f5f9;text-align:left;font-weight:600;color:var(--muted)}
th,td{border:1px solid var(--line);padding:7px 12px}
tbody tr:nth-child(even){background:#fafbfc}
.grid2{display:grid;grid-template-columns:1fr;gap:16px}
@media(min-width:700px){.grid2{grid-template-columns:1fr 1fr}}
footer{margin-top:28px;color:var(--faint);font-size:12px;text-align:center}
footer a{color:var(--muted);text-decoration:none;border-bottom:1px dotted var(--faint)}
footer a:hover{color:var(--accent)}
</style></head><body><div class="wrap">
<span class="badge">NL → SQL · 幻觉治理</span>
<h1>业务 DataAgent Demo</h1>
<div class="sub">自然语言 → 指标口径 → SQL → <b>四道闸</b> → <b>三裁判</b>（fail-closed）→ 结论 · D1 + Workers AI</div>
<div class="card"><div class="row"><input id="q" value="上周华东新客 7 日留存是多少？"><button id="btn" onclick="ask()">查询</button></div>
<div class="chips" id="chips"></div></div>
<div id="out"></div>
<footer>Dusk · 数据 FDE 作品 · <a href="https://github.com/duskly-jpg/data-agent" target="_blank" rel="noopener">github.com/duskly-jpg/data-agent</a></footer>
</div>
<script>
const samples=['上周华东新客 7 日留存是多少？','上周华东的 GMV 是多少？','近 7 天华北的日活怎么样？','上周华南的支付转化率是多少？','全区域的复购率是多少？'];
document.getElementById('chips').innerHTML=samples.map((s,i)=>'<span class="chip" data-i="'+i+'">'+s+'</span>').join('');
document.getElementById('chips').addEventListener('click',function(e){
  if(!e.target.classList.contains('chip'))return;
  document.getElementById('q').value=samples[Number(e.target.dataset.i)];ask();
});
function setBusy(b){
  var btn=document.getElementById('btn');
  btn.disabled=b;
  btn.innerHTML=b?'<span class="spin"></span>查询中':'查询';
}
async function ask(){
  var q=document.getElementById('q').value,out=document.getElementById('out');
  setBusy(true);out.innerHTML='';
  try{
    var r=await fetch('/api/ask',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question:q})}).then(function(x){return x.json()});
    var h='<div class="card"><span class="tag '+(r.ok?'ok':'no')+'">'+(r.ok?'✓ 放行':'✗ 拦截')+'</span>'+
      '<div class="meta">'+r.stage+' · '+r.reason+'</div>'+
      '<div class="meta">'+r.source+'<i>|</i>'+r.metric_name+'<i>|</i>累计拦截 '+r.blocked_total+' 条</div></div>';
    if(r.sql)h+='<div class="card"><div class="stagelabel">候选 SQL（参数化）</div><pre>'+esc(r.sql)+'</pre>'+
      (r.params?'<div class="meta">参数 '+esc(JSON.stringify(r.params))+'</div>':'')+'</div>';
    var js=Object.entries(r.judges||{});
    if(js.length){
      h+='<div class="card"><div class="stagelabel">三裁判 · Fail-closed</div><div class="judges">'+
        js.map(function(p){
          var v=String(p[1]);var cls=/pass|ok|true/i.test(v)&&!/fail|reject|false/i.test(v)?'pass':'fail';
          return '<div class="judge '+cls+'"><b>'+esc(p[0])+'</b><span>'+esc(v)+'</span></div>';
        }).join('')+'</div></div>';
    }
    if(r.conclusion)h+='<div class="card"><div class="stagelabel">结论</div><div class="conc">'+esc(r.conclusion)+'</div></div>';
    if(r.rows&&r.rows.length){
      var keys=Object.keys(r.rows[0]);
      h+='<div class="card"><div class="stagelabel">结果样本</div><table><thead><tr>'+
        keys.map(function(k){return '<th>'+esc(k)+'</th>'}).join('')+
        '</tr></thead><tbody>'+
        r.rows.slice(0,5).map(function(row){return '<tr>'+keys.map(function(k){return '<td>'+esc(row[k])+'</td>'}).join('')+'</tr>'}).join('')+
        '</tbody></table></div>';
    }
    out.innerHTML=h;
  }catch(e){out.innerHTML='<div class="card no">请求失败：'+esc(e)+'</div>'}
  setBusy(false);
}
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]})}
</script></body></html>`;

// ---------- ADS/DWS 物化层 ----------
// 口径真源 = sql/schema.sql（此处内嵌同源副本，schema 改了必须同步这里）
// 物化动机：实时视图每次提问都从 ods 底表全量聚合（单问几十万行读），
// D1 免费档 500 万行读/天扛不住；物化后单问读降两个数量级。
const MV_DEFS = [
  ['dws_region_daily_mv', `SELECT * FROM dws_rdev_a UNION ALL SELECT * FROM dws_rdev_b`],
  ['ads_daily_region_mv', `SELECT dt, region,   SUM(CASE WHEN metric='dau'          THEN val ELSE 0 END) AS dau,   SUM(CASE WHEN metric='new_users'    THEN val ELSE 0 END) AS new_users,   SUM(CASE WHEN metric='gmv'          THEN val ELSE 0 END) AS gmv,   SUM(CASE WHEN metric='paid_orders'  THEN val ELSE 0 END) AS paid_orders,   SUM(CASE WHEN metric='pay_uv'       THEN val ELSE 0 END) AS pay_uv,   SUM(CASE WHEN metric='view_uv'      THEN val ELSE 0 END) AS view_uv,   SUM(CASE WHEN metric='cart_uv'      THEN val ELSE 0 END) AS cart_uv,   SUM(CASE WHEN metric='checkout_uv'  THEN val ELSE 0 END) AS checkout_uv FROM dws_region_daily GROUP BY dt, region`],
  ['ads_retention_mv', `WITH cohort AS (   SELECT u.user_id, u.region, u.reg_dt   FROM dwd_user u, meta m   WHERE m.key = 'anchor_date'     AND u.reg_dt <= date(m.value, '-7 day') ), rev AS (   SELECT c.user_id, c.reg_dt, c.region,     MAX(CASE WHEN e.dt > c.reg_dt AND e.dt <= date(c.reg_dt,'+1 day')               AND e.event_type='app_open' THEN 1 ELSE 0 END) AS r1,     MAX(CASE WHEN e.dt > c.reg_dt AND e.dt <= date(c.reg_dt,'+7 day')               AND e.event_type='app_open' THEN 1 ELSE 0 END) AS r7   FROM cohort c LEFT JOIN dwd_event e ON e.user_id = c.user_id   GROUP BY c.user_id, c.reg_dt, c.region ) SELECT reg_dt AS cohort_dt, region,        COUNT(*) AS new_users,        SUM(r1)  AS retained_1d,        ROUND(1.0*SUM(r1)/COUNT(*), 4) AS retention_1d_rate,        SUM(r7)  AS retained_7d,        ROUND(1.0*SUM(r7)/COUNT(*), 4) AS retention_7d_rate FROM rev GROUP BY reg_dt, region`],
  ['ads_repurchase_mv', `WITH u AS (   SELECT user_id, region, COUNT(DISTINCT dt) AS buy_days   FROM dwd_order WHERE status='paid'   GROUP BY user_id, region ) SELECT region,        SUM(CASE WHEN buy_days>=2 THEN 1 ELSE 0 END) AS repurchase_users,        COUNT(*) AS total_users,        ROUND(1.0*SUM(CASE WHEN buy_days>=2 THEN 1 ELSE 0 END)/COUNT(*), 4) AS repurchase_rate FROM u GROUP BY region`],
];

async function refreshMaterialized(env) {
  const counts = {};
  for (const [tbl, srcSql] of MV_DEFS) {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM ${tbl}`),
      env.DB.prepare(`INSERT INTO ${tbl} ${srcSql}`),
    ]);
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).all();
    counts[tbl] = r.results && r.results[0] ? r.results[0].n : 0;
  }
  return counts;
}

export default {
  // 定时刷新物化表：北京 02:40 低峰期跑一遍（数据重灌后也会自动追平）
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refreshMaterialized(env).catch(() => {}));
  },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (request.method === 'OPTIONS') return json({}, 204);
    if (u.pathname === '/') return new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8', ...SEC_HEADERS } });
    if (u.pathname === '/api/health') {
      try {
        const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM ads_daily_region').all();
        const n = r.results && r.results[0] ? r.results[0].n : 0;
        return json({ ok: true, d1: 'connected', rows: n, ai: !!env.AI, anchor: env.ANCHOR_DATE });
      } catch (e) { return json({ ok: false, error: e.message }, 500); }
    }
    if (u.pathname === '/api/metrics') {
      return json(SPEC.metrics.map(m => ({ key: m.key, name: m.name, desc: m.desc, dims: m.dims })));
    }
    if (u.pathname === '/api/admin/refresh' && request.method === 'POST') {
      // 手动刷新物化表（数据重灌后即时追平）：需 X-Refresh-Token
      if (!env.REFRESH_TOKEN || request.headers.get('X-Refresh-Token') !== env.REFRESH_TOKEN) {
        return json({ ok: false, reason: 'unauthorized' }, 401);
      }
      const counts = await refreshMaterialized(env);
      return json({ ok: true, refreshed: counts, at: new Date().toISOString() });
    }
    if (u.pathname === '/api/ask' && request.method === 'POST') return handleAsk(request, env);
    return json({ error: 'not found' }, 404);
  },
};
