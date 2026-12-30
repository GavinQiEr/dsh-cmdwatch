// dsh-cmdwatch —— DSH 0.4 后台任务观察者读取（jobs.readAt）回归测试
//
// 覆盖两个真实故障：
//   1. 短任务在第一次 500ms 轮询前已经 completed：旧实现只轮询 running/stopping，
//      跳过读取，面板整段输出为空；修复后终止时仍做一次最终读取。
//   2. DSH 0.4 起 jobs.read 是模型消费游标，插件轮询会抢走官方 job_output 的增量；
//      修复后使用 jobs.readAt(id, from, owner) 观察者读取，不推进模型游标。
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let pass = 0, fail = 0;
const assert = (name, cond, extra) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (cond ? '' : '  → ' + JSON.stringify(extra)));
  cond ? pass++ : fail++;
};

const here = dirname(fileURLToPath(import.meta.url));
const libDir = join(here, 'lib');
const source = readFileSync(join(libDir, 'index.js'), 'utf8');
const ORIGINAL_IMPORT = 'import { defineTool } from "@deepseek-ai/dsh-tools";';
const tmpEntry = join(libDir, '.index.under-readat-test.mjs');
writeFileSync(tmpEntry, source.replace(ORIGINAL_IMPORT, 'const defineTool = (d) => d;'), 'utf8');

let plugin;
try {
  plugin = await import(pathToFileURL(tmpEntry).href);
} finally {
  rmSync(tmpEntry, { force: true });
}

const ME = { id: 'session-me' };
const OTHER = { id: 'session-other' };

// ---- 模拟 DSH 0.4 jobs-local：owner {id}、绝对偏移 readAt、模型消费游标 read ----
const store = new Map();
const readAtCalls = [];
const readCalls = [];
const viewOf = (j) => ({
  id: j.id, kind: j.kind, label: j.label, status: j.status,
  owner: j.owner, detail: j.detail, startedAt: j.startedAt, finishedAt: j.finishedAt,
  output: { total: j.total, earliest: 0 }
});
const makeJob = (id, label = id) => {
  const j = { id, kind: 'pwsh', label, owner: ME.id, status: 'running', startedAt: 1, total: 0, chunks: [], modelCursor: 0 };
  store.set(id, j);
  return j;
};
const appendText = (j, text) => {
  j.chunks.push({ at: j.total, text, channel: 'stdout' });
  j.total += Buffer.byteLength(text);
};
const finishJob = (j, tail = '') => {
  if (tail) appendText(j, tail);
  j.status = 'completed';
  j.finishedAt = 2;
};
const expectAccess = (j, caller) => {
  if (j.owner !== undefined && j.owner !== caller) throw new Error(`job ${j.id} belongs to another session`);
};
const readFrom = (j, from) => {
  const chunks = j.chunks.filter((c) => c.at + Buffer.byteLength(c.text) > from);
  return { chunks, next: j.total, lossy: false };
};
const jobs = {
  list(caller) { return [...store.values()].filter((j) => j.owner === undefined || j.owner === caller).map(viewOf); },
  get(id, caller) {
    const j = store.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    expectAccess(j, caller);
    return viewOf(j);
  },
  readAt(id, from, caller) {
    const j = store.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    expectAccess(j, caller);
    readAtCalls.push({ id, from, caller });
    return readFrom(j, from);
  },
  read(id, caller) {
    const j = store.get(id);
    if (!j) throw new Error(`unknown job ${id}`);
    expectAccess(j, caller);
    readCalls.push({ id, caller });
    const read = readFrom(j, j.modelCursor);
    j.modelCursor = j.total;
    return { ...read, job: viewOf(j) };
  }
};

const handlers = new Map();
const endpoints = new Map();
let pollFn;
const timer = { interval(fn) { pollFn = fn; return () => {}; } };
const ctx = {
  get(name) {
    if (name === 'jobs') return jobs;
    if (name === 'std:timer') return timer;
    return undefined;
  },
  on(event, fn) { handlers.set(event, fn); },
  effect(fn) { const off = fn(); return () => { if (typeof off === 'function') off(); }; },
  webServer: { register(route) { endpoints.set(route.path, route.handler); return () => {}; } },
  shell: {}
};
plugin.apply(ctx, {});

const tick = () => { if (pollFn) pollFn(); };
const call = (event, ...args) => handlers.get(event)(...args);
const snapshot = () => {
  const res = { body: '', writeHead() {}, end(body) { this.body = body; } };
  endpoints.get('/cmdmon/snapshot')({ url: '/cmdmon/snapshot?since=0&all=1' }, res);
  return JSON.parse(res.body);
};
const recOf = (key) => snapshot().records.find((r) => r.key === key);
const startBackground = (callId, jobId) => {
  const args = { command: `bg ${jobId}`, run_in_background: true, workdir: join(here, '.') };
  call('tools/execute', { name: 'pwsh', callId, agent: ME, arguments: args }, () => {});
  call('tools/result', { name: 'pwsh', callId, agent: ME, arguments: args },
    { value: { kind: 'background', jobId } });
};
const setStream = async (enabled) => {
  await new Promise((resolve) => {
    const res = { body: '', writeHead() {}, end(body) { this.body = body; resolve(JSON.parse(body)); } };
    let onData, onEnd;
    const req = { url: '/cmdmon/setStream', on(event, fn) { if (event === 'data') onData = fn; if (event === 'end') onEnd = fn; } };
    const pending = endpoints.get('/cmdmon/setStream')(req, res);
    onData(JSON.stringify({ enabled }));
    onEnd();
    void pending;
  });
};

// ---- 场景 1：短任务在第一次轮询前已经终止，仍必须读到完整输出 ----
const short = makeJob('pwsh-short');
startBackground('call_short', 'pwsh-short');
appendText(short, 'short-1\n');
finishJob(short, 'short-2 done\n');
tick();
let rec = recOf('job:pwsh-short');
assert('短任务首次轮询即终止：面板仍拿到完整输出',
  rec && rec.status === 'completed' && rec.output.includes('short-1') && rec.output.includes('short-2 done'));
assert('短任务最终读取以观察者偏移 0 开始', readAtCalls.some((c) => c.id === 'pwsh-short' && c.from === 0 && c.caller === ME.id));
const shortReads = readAtCalls.filter((c) => c.id === 'pwsh-short').length;
tick();
assert('终止并完成最终读取后不再轮询该任务', readAtCalls.filter((c) => c.id === 'pwsh-short').length === shortReads);
assert('插件不再调用消耗性的 jobs.read 抢模型游标', readCalls.length === 0);
const modelRead = jobs.read('pwsh-short', ME.id);
assert('官方 job_output 仍能读到完整输出（模型游标未被插件推进）',
  modelRead.chunks.map((c) => c.text).join('') === 'short-1\nshort-2 done\n');

// ---- 场景 2：长任务增量读取，终止时补齐最终 drain 的尾部 ----
const long = makeJob('pwsh-long');
startBackground('call_long', 'pwsh-long');
tick();
appendText(long, 'long-1\n');
tick();
rec = recOf('job:pwsh-long');
assert('运行中增量输出实时进入面板', rec && rec.output.includes('long-1') && rec.status === 'running');
appendText(long, 'long-2\n');
finishJob(long, 'long-3 final\n');
tick();
rec = recOf('job:pwsh-long');
assert('终止时补读尾部，不丢最终 drain 输出',
  rec && rec.output.includes('long-1') && rec.output.includes('long-2') && rec.output.includes('long-3 final'));
const longOffsets = readAtCalls.filter((c) => c.id === 'pwsh-long').map((c) => c.from);
assert('观察者按绝对偏移推进读取', longOffsets.length >= 3 && longOffsets[0] === 0
  && longOffsets.every((v, i) => i === 0 || v >= longOffsets[i - 1]));

// ---- 场景 3：关闭实时流后，运行中不读取，但任务结束后仍显示完整输出 ----
await setStream(false);
const noStream = makeJob('pwsh-nostream');
startBackground('call_nostream', 'pwsh-nostream');
appendText(noStream, 'NS-1\n');
tick();
rec = recOf('job:pwsh-nostream');
assert('关闭实时流：运行中不主动读取', rec && rec.output === '' && readAtCalls.every((c) => c.id !== 'pwsh-nostream'));
finishJob(noStream, 'NS-2 final\n');
tick();
rec = recOf('job:pwsh-nostream');
assert('关闭实时流：终止后仍一次性读取完整输出',
  rec && rec.status === 'completed' && rec.output.includes('NS-1') && rec.output.includes('NS-2 final'));
await setStream(true);

// ---- 场景 4：多会话隔离保持 ----
const other = makeJob('pwsh-other');
other.owner = OTHER.id;
appendText(other, 'other-output\n');
finishJob(other);
tick();
assert('其他会话的任务不会进入本会话读取范围', readAtCalls.every((c) => c.id !== 'pwsh-other'));

console.log(`\n结果: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
