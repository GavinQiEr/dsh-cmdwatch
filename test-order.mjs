// dsh-cmdwatch 面板排序/分组单测：node test-order.mjs
import { DONE_LINGER_MS, isLiveRecord, nextAutoExpand, partitionRecords, pickAutoExpandTarget, recordDoneAt, sortRecords, toggleExpanded, withoutBackgroundParents } from './client/order.js';

let pass = 0, fail = 0;
const assert = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name);
  cond ? pass++ : fail++;
};

const rec = (key, status, startedAt) => ({ key, status, startedAt });

// ---- 运行中置顶 ----
const list = [
  rec('c1', 'completed', 3000),
  rec('r1', 'running', 1000),   // 开始最早，但正在运行 → 应置顶
  rec('c2', 'completed', 4000),
  rec('r2', 'running', 2000)
];
const sorted = sortRecords(list);
assert('运行中置顶（即使开始时间最早）',
  sorted[0].key === 'r2' && sorted[1].key === 'r1');
assert('运行中内部仍按开始时间倒序（新的在前）', sorted[0].startedAt > sorted[1].startedAt);
assert('其余按开始时间倒序', sorted[2].key === 'c2' && sorted[3].key === 'c1');

// ---- stopping 也算"进行中" ----
const s2 = sortRecords([rec('c', 'completed', 9000), rec('s', 'stopping', 1)]);
assert('stopping 与 running 同属置顶区', s2[0].key === 's' && isLiveRecord(s2[0]));

// ---- 其它状态不置顶 ----
const s3 = sortRecords([
  rec('a', 'killed', 5000), rec('b', 'failed', 6000), rec('c', 'unknown', 7000), rec('d', 'completed', 100)
]);
assert('failed/killed/unknown 都不置顶，按时间倒序',
  s3.map((r) => r.key).join() === 'c,b,a,d');

// ---- 稳定与不可变 ----
const tie = [rec('t1', 'completed', 1000), rec('t2', 'completed', 1000), rec('t3', 'completed', 1000)];
assert('时间相同保持原顺序（稳定排序）', sortRecords(tie).map((r) => r.key).join() === 't1,t2,t3');
assert('不修改入参数组', list.map((r) => r.key).join() === 'c1,r1,c2,r2');

// ---- 边界 ----
assert('空数组安全', sortRecords([]).length === 0);
assert('非数组安全', sortRecords(undefined).length === 0 && sortRecords(null).length === 0);
assert('缺少 startedAt 视为 0',
  sortRecords([rec('x', 'completed', undefined), rec('y', 'completed', 5)])[0].key === 'y');
assert('isLiveRecord 判定', isLiveRecord(rec('a', 'running', 1)) && isLiveRecord(rec('b', 'stopping', 1))
  && !isLiveRecord(rec('c', 'completed', 1)) && !isLiveRecord(null));

// ---- 分组：运行中 / 刚完成（5 秒停留）/ 已完成 ----
const done = (key, startedAt, finishedAt) => ({ key, status: 'completed', startedAt, finishedAt });
const now = 1_000_000;
const groups = partitionRecords([
  rec('run1', 'running', 100),
  rec('run2', 'stopping', 200),
  done('fresh1', 300, now - 1000),     // 完成 1 秒 → 仍留在主表
  done('fresh2', 400, now - 4999),     // 完成 4999ms → 仍留在主表（边界内）
  done('old1', 500, now - 5000),       // 恰好 5000ms → 进已完成组（边界外）
  done('old2', 600, now - 60000)
], now);
assert('运行中一组、刚完成一组、已完成一组',
  groups.live.length === 2 && groups.fresh.length === 2 && groups.done.length === 2);
assert('停留边界：4999ms 留主表，5000ms 进已完成',
  groups.fresh.map((r) => r.key).sort().join() === 'fresh1,fresh2'
  && groups.done.map((r) => r.key).sort().join() === 'old1,old2');
assert('各分组内部按开始时间倒序',
  groups.live[0].key === 'run2' && groups.fresh[0].key === 'fresh2' && groups.done[0].key === 'old2');
assert('DONE_LINGER_MS 默认 5 秒', DONE_LINGER_MS === 5000);
assert('缺 finishedAt 的终态记录直接进已完成组（不会一直占主表）',
  partitionRecords([{ key: 'k', status: 'failed', startedAt: now - 10_000 }], now).done.length === 1);
assert('finishedAt 缺失时 recordDoneAt 退回 startedAt',
  recordDoneAt({ status: 'completed', startedAt: 42 }) === 42 && recordDoneAt({}) === 0);
assert('时钟偏差（完成时刻在未来）按刚完成处理',
  partitionRecords([done('future', 1, now + 5000)], now).fresh.length === 1);
assert('可自定义停留时长', (() => {
  const p = partitionRecords([done('x', 1, now - 1200)], now, 1000);
  return p.done.length === 1 && p.fresh.length === 0;
})());
assert('分组不修改入参且空输入安全',
  (() => { const input = [done('a', 1, now - 99999)]; partitionRecords(input, now); return input[0].key === 'a'; })()
  && partitionRecords(undefined, now).done.length === 0 && partitionRecords(null, now).live.length === 0);

// ---- 顶部运行中记录的自动展开 ----
assert('没有运行中记录时不抢展开态', nextAutoExpand({ current: 'x', topLiveKey: undefined, manualCollapsedKey: null }) === undefined);
assert('顶部运行中的记录 → 自动展开',
  nextAutoExpand({ current: null, topLiveKey: 'run1', manualCollapsedKey: null }) === 'run1');
assert('已展开的那条不重复动作',
  nextAutoExpand({ current: 'run1', topLiveKey: 'run1', manualCollapsedKey: null }) === undefined);
assert('用户手动收起过的那条不再自动展开',
  nextAutoExpand({ current: null, topLiveKey: 'run1', manualCollapsedKey: 'run1' }) === undefined);
assert('换了新的运行中记录仍会自动展开（手动标记只对那条有效）',
  nextAutoExpand({ current: null, topLiveKey: 'run2', manualCollapsedKey: 'run1' }) === 'run2');
assert('手动展开了别的记录时，顶部运行中的记录仍会被自动展开',
  nextAutoExpand({ current: 'other', topLiveKey: 'run1', manualCollapsedKey: null }) === 'run1');

// ---- 自动展开目标：优先「任务」行（子进程），而不是父级「工具」行 ----
const toolLive = { key: 'tool:call_1', kind: 'tool', status: 'running', startedAt: 2000 };
const jobLive = { key: 'job:pwsh-1', kind: 'job', status: 'running', startedAt: 1990 };

assert('父级工具行排在最上时，仍选子级任务行',
  pickAutoExpandTarget([toolLive, jobLive]) === jobLive);
assert('子级任务行排在最上时，选它自己',
  pickAutoExpandTarget([jobLive, toolLive]) === jobLive);
assert('只有工具行（前台命令）时，退回最上面那条',
  pickAutoExpandTarget([toolLive]) === toolLive);
assert('没有运行中记录 → undefined', pickAutoExpandTarget([]) === undefined);
assert('非数组 → undefined', pickAutoExpandTarget(null) === undefined);
assert('多个任务行时取最上面那个任务行',
  pickAutoExpandTarget([toolLive, { key: 'job:2', kind: 'job' }, { key: 'job:3', kind: 'job' }]).key === 'job:2');

// 组合：自动展开最终落在子级任务行上
const picked = pickAutoExpandTarget([toolLive, jobLive]);
assert('组合：nextAutoExpand 展开的是子级任务行',
  nextAutoExpand({ current: 'tool:call_1', topLiveKey: picked.key, manualCollapsedKey: null }) === 'job:pwsh-1');

// ---- 隐藏后台任务的父级「工具」行 ----
const parent = { key: 'tool:call_A', kind: 'tool', status: 'completed', startedAt: 100 };
const child = { key: 'job:pwsh-9', kind: 'job', status: 'running', startedAt: 101, parentCallId: 'call_A' };
const fgTool = { key: 'tool:call_B', kind: 'tool', status: 'running', startedAt: 102 };
const orphanJob = { key: 'job:pwsh-8', kind: 'job', status: 'running', startedAt: 99 };

assert('有任务行时隐藏其父级工具行', !withoutBackgroundParents([parent, child]).some((r) => r.key === 'tool:call_A'));
assert('非父级的工具行保留（前台命令）', withoutBackgroundParents([parent, child, fgTool]).some((r) => r.key === 'tool:call_B'));
assert('没有任务行时工具行保留', withoutBackgroundParents([fgTool]).length === 1);
assert('无 parentCallId 的任务行不影响过滤', withoutBackgroundParents([orphanJob, fgTool]).length === 2);
assert('空/非法输入安全', withoutBackgroundParents([]).length === 0 && withoutBackgroundParents(null).length === 0);
assert('过滤后顺序不变', withoutBackgroundParents([child, fgTool]).map((r) => r.key).join(',') === 'job:pwsh-9,tool:call_B');

// ---- 单项展开/收起（记录行与"原始命令"共用）----
assert('点同一条 → 收起', toggleExpanded('k1', 'k1') === null);
assert('点别的 → 切换过去', toggleExpanded('k1', 'k2') === 'k2');
assert('原本没有展开项 → 展开该条', toggleExpanded(null, 'k1') === 'k1');

console.log('\n结果: ' + pass + ' pass, ' + fail + ' fail');
process.exit(fail ? 1 : 0);
