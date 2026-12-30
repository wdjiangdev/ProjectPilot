// ProjectPilot 排程引擎测试套件（无依赖，Node >= 18）
//
// 运行方式（整合进仓库后，假设本文件位于 <repo>/tests/）：
//   node tests/scheduling-engine.test.mjs
// 仓库不在默认位置时：
//   PP_REPO=/path/to/ProjectPilot node tests/scheduling-engine.test.mjs
//
// 原理：从 index.html 中按函数名抽取真实排程函数源码（大括号配平扫描），
// 与 workcal.js 一起在 vm 沙箱上下文中求值，注入 state/cal/toast 等桩。
// 不复制实现逻辑；仓库函数改名/删除时本套件会直接报错，提醒同步更新。
// 注意：withCal/taskCost/taskEVM/trackEdit 在 index.html 后段被 monkey-patch
// （资源日历、分时费率/累算、实际工时联动进度），本套件抽取的是基础函数，
// 因此资源日历对排程的影响不在覆盖范围内；基础函数的语义与覆盖版保持一致。
//
// 期望值语义来源：MS Project 自动计划任务语义（标准日历周一至周五、
// 每天 8 小时；FS 滞后 0 = 后续在前置完成后的下一个工作时段开始；
// 约束 SNLT/FNLT 为柔性约束，前置关系优先、约束被违反时应提示而非
// 反向违反依赖；期限 deadline 参与总浮时；总浮时 <= 0 为关键任务）。
// 中国节假日/调休期望值按 workcal.js 内置 2026 年国务院安排。
// 失败用例 = 与上述语义不一致，报告中区分“实现 bug”与“语义差异/未实现”。
//
// 退出码：全部通过 0；有失败 1（便于 CI 集成）。

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = process.env.PP_REPO ? resolve(process.env.PP_REPO) : resolve(here, "..");
const html = readFileSync(join(REPO, "index.html"), "utf8");
const workcalSrc = readFileSync(join(REPO, "workcal.js"), "utf8");

// ---- 按函数名抽取函数声明源码（处理字符串/注释内的大括号） ----
function extractFn(src, name) {
  const re = new RegExp("function\\s+" + name + "\\s*\\(");
  const m = re.exec(src);
  if (!m) throw new Error("index.html 中找不到函数 " + name + "（可能已改名，请同步测试）");
  let i = src.indexOf("{", m.index);
  let depth = 0, inStr = null, inLine = false, inBlock = false, prev = "";
  for (let j = i; j < src.length; j++) {
    const c = src[j], n = src[j + 1] || "";
    if (inLine) { if (c === "\n") inLine = false; continue; }
    if (inBlock) { if (c === "*" && n === "/") { inBlock = false; j++; } continue; }
    if (inStr) {
      if (c === "\\") { j++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === "/" && n === "/") { inLine = true; j++; continue; }
    if (c === "/" && n === "*") { inBlock = true; j++; continue; }
    if (c === "/" && "(,=:[!&|?{};+-*%<>^~".includes(prev)) {
      // 正则字面量：跳到未转义的结束 /（处理字符类 [] 内的 / 与 {} 量词）
      let inClass = false;
      for (j++; j < src.length; j++) {
        const rc = src[j];
        if (rc === "\\") { j++; continue; }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) break;
        else if (rc === "\n") break;
      }
      prev = "/";
      continue;
    }
    if (!/\s/.test(c)) prev = c;
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return src.slice(m.index, j + 1); }
  }
  throw new Error("函数 " + name + " 大括号不配平");
}

const FNS = [
  "fmtD", "parseD", "addDays", "diffDays",
  "isWorkday", "withCal", "splitGaps", "gapSum", "gapRanges",
  "nextWorkday", "addWorkdays", "subWorkdays", "snapWorkday", "snapBack",
  "workdaysBetween", "workdayDiff",
  "HM", "encPos", "decH", "dayOf", "addWH", "spanH", "startPos", "endPos",
  "taskEnd", "normDeps", "parseDepsText", "depsToText", "depLagDays",
  "rowNoMap", "rowNo", "rowIdOf",
  "topoSort", "depSpan", "depCand", "consNeedsDate", "consOnFinish",
  "sanitizeState", "safeLinkUrl", "csvEscapeCell", "computeResWarn",
  "scheduleAll", "computeFloats", "flatTasks", "byId",
  "curBaseline", "baselineMap", "varianceOf", "saveBaseline", "pruneBaselines",
  "parseAsg", "resList", "resByName", "mkRes", "ensureResources",
  "taskWork", "taskCost", "statusDate", "plannedPct", "taskEVM", "evmRatios",
  "trackEdit", "taskDays", "usageData", "clearLeveling", "levelResources",
  "calList", "calById", "customWork", "keyWork",
];

const ctx = {
  console,
  state: null,
  cal: null,
  _tcal: "",
  _presetCache: {},
  floatMap: {},
  _rnCache: null,
  _depParseErrs: [],
  consConflictMap: {},
  cycMap: {},
  blockedMap: {},
  resWarnMap: {},
  resOverMap: {},
  _resWarnSig: null,
  HOURS_PER_DAY: 8,
  CONS_TYPES: ["ASAP", "ALAP", "SNET", "SNLT", "FNET", "FNLT", "MSO", "MFO"],
  toast: (m) => { ctx._toasts.push(String(m)); },
  tr: (k) => k,
  confirm: () => true,
  render: () => {},
  save: () => {},
  _toasts: [],
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(workcalSrc, ctx, { filename: "workcal.js" });
vm.runInContext(FNS.map((n) => extractFn(html, n)).join("\n"), ctx, { filename: "extracted.js" });

// ---- 测试脚手架 ----
let pass = 0, fail = 0;
const failures = [];
function test(name, fn) {
  try { fn(); pass++; console.log("PASS  " + name); }
  catch (e) {
    fail++; failures.push(name + " :: " + e.message);
    console.log("FAIL  " + name + "\n      " + e.message);
  }
}
function eq(actual, expected, what) {
  if (actual !== expected)
    throw new Error((what || "值") + " 期望 " + JSON.stringify(expected) + "，实际 " + JSON.stringify(actual));
}
function ok(cond, what) { if (!cond) throw new Error(what || "断言失败"); }

// 重置为干净项目：mode=WE 仅周末（隔离中国节假日），CN 用内置日历
function setup(tasks, opts = {}) {
  ctx.cal = ctx.WORKCAL.defaults(opts.mode || "WE");
  ctx.state = {
    tasks, seq: 1000, unit: opts.unit || "day", resources: opts.resources || [],
    baseline: null, baselines: {}, baseDates: {}, baseIdx: 0,
    statusDate: opts.statusDate || "", resWarn: true, cals: opts.cals || [],
  };
  ctx._tcal = ""; ctx.floatMap = {}; ctx._toasts = [];
  ctx._rnCache = null; ctx._depParseErrs = [];
  ctx.consConflictMap = {}; ctx.cycMap = {}; ctx.blockedMap = {};
  ctx.resWarnMap = {}; ctx.resOverMap = {}; ctx._resWarnSig = null;
  return ctx.state;
}
let _seq = 0;
function T(o) {
  return Object.assign({
    id: "t" + (++_seq), name: o.name || ("T" + _seq), type: "task", group: "",
    start: "2026-03-02", dur: 5, deps: [], deadline: "", owner: "",
    progress: 0, manual: false, cons: "ASAP", consDate: "",
  }, o);
}
function dep(p, type, lag) { return { id: p.id, type: type || "FS", lag: lag || 0 }; }
// 基准：A 2026-03-02(周一) 起 5 个工作日 -> 03-06(周五) 完成
function pair(type, lag, bDur) {
  const a = T({ name: "A" });
  const b = T({ name: "B", dur: bDur == null ? 3 : bDur, deps: [dep(a, type, lag)] });
  setup([a, b]); ctx.scheduleAll();
  return { a, b };
}

// ================= 四种依赖 + 正负 lag（WE 日历） =================
test("FS+0：后续在前置完成后的下一工作日开始", () => {
  const { b } = pair("FS", 0); eq(b.start, "2026-03-09", "B.start");
});
test("FS+2：滞后 2 个工作日", () => {
  const { b } = pair("FS", 2); eq(b.start, "2026-03-11", "B.start");
});
test("FS-2：提前量 2 个工作日", () => {
  const { b } = pair("FS", -2); eq(b.start, "2026-03-05", "B.start");
});
test("SS+0：与前置同日开始", () => {
  const { b } = pair("SS", 0); eq(b.start, "2026-03-02", "B.start");
});
test("SS+2", () => {
  const { b } = pair("SS", 2); eq(b.start, "2026-03-04", "B.start");
});
test("SS-1：早于前置开始 1 个工作日", () => {
  const { b } = pair("SS", -1); eq(b.start, "2026-02-27", "B.start");
});
test("FF+0：与前置同日完成", () => {
  const { b } = pair("FF", 0); eq(b.start, "2026-03-04", "B.start"); eq(ctx.taskEnd(b), "2026-03-06", "B.end");
});
test("FF+2", () => {
  const { b } = pair("FF", 2); eq(ctx.taskEnd(b), "2026-03-10", "B.end");
});
test("FF-1", () => {
  const { b } = pair("FF", -1); eq(ctx.taskEnd(b), "2026-03-05", "B.end");
});
test("SF+0：后续完成 = 前置开始", () => {
  const { b } = pair("SF", 0); eq(ctx.taskEnd(b), "2026-03-02", "B.end"); eq(b.start, "2026-02-26", "B.start");
});
test("SF+5", () => {
  const { b } = pair("SF", 5); eq(ctx.taskEnd(b), "2026-03-09", "B.end");
});
test("多前置取最晚约束", () => {
  const a = T({ name: "A" }), c = T({ name: "C", dur: 8 });
  const b = T({ name: "B", deps: [dep(a), dep(c)] });
  setup([a, c, b]); ctx.scheduleAll();
  eq(b.start, "2026-03-12", "B.start"); // C 03-02..03-11
});
test("里程碑 FS 后续次日开始", () => {
  const m = T({ name: "M", type: "milestone", dur: 0, start: "2026-03-06" });
  const b = T({ name: "B", deps: [dep(m)] });
  setup([m, b]); ctx.scheduleAll(); eq(b.start, "2026-03-09", "B.start");
});
test("手动任务不被前置推移，但仍驱动后续", () => {
  const a = T({ name: "A" });
  const b = T({ name: "B", manual: true, dur: 3, start: "2026-03-16", deps: [dep(a)] });
  const c = T({ name: "C", deps: [dep(b)] });
  setup([a, b, c]); ctx.scheduleAll();
  eq(b.start, "2026-03-16", "B.start"); eq(c.start, "2026-03-19", "C.start"); // B 16,17,18
});
test("停用任务不再驱动后续", () => {
  const a = T({ name: "A", inactive: true });
  const b = T({ name: "B", start: "2026-03-02", deps: [dep(a)] });
  setup([a, b]); ctx.scheduleAll(); eq(b.start, "2026-03-02", "B.start");
});
test("百分比 lag（MS Project 支持 50%）应被解析", () => {
  const a = T({ name: "A" }), b = T({ name: "B" });
  setup([a, b]);
  const ds = ctx.parseDepsText("1FS+50%");
  eq(ds.length, 1, "解析出的依赖数");
});

// ================= 节假日 / 调休（CN 日历） =================
test("春节假期：工期跨假期顺延（02-13 起 3 天，含 02-14 调休补班）", () => {
  const a = T({ name: "A", start: "2026-02-13", dur: 3 });
  setup([a], { mode: "CN" }); ctx.scheduleAll();
  eq(ctx.taskEnd(a), "2026-02-24", "A.end"); // 13(五) 14(六补班) 15-23 假 24(二)
});
test("国庆假期 + 调休：09-30 起 3 天", () => {
  const a = T({ name: "A", start: "2026-09-30", dur: 3 });
  setup([a], { mode: "CN" }); ctx.scheduleAll();
  eq(ctx.taskEnd(a), "2026-10-09", "A.end"); // 09-30, 10-01..07 假, 10-08, 10-09
});
test("调休补班日是工作日（2026-10-10 周六）", () => {
  setup([], { mode: "CN" });
  eq(ctx.WORKCAL.isWork("2026-10-10", ctx.cal), true, "10-10 isWork");
  eq(ctx.WORKCAL.isWork("2026-10-03", ctx.cal), false, "10-03 isWork");
});
test("FS 跨春节：前置节前完成，后续节后开始", () => {
  const a = T({ name: "A", start: "2026-02-09", dur: 5 }); // 09..13
  const b = T({ name: "B", deps: [dep(a)] });
  setup([a, b], { mode: "CN" }); ctx.scheduleAll();
  eq(b.start, "2026-02-14", "B.start"); // 02-14 调休补班
});
test("任务日历：自定义日历周六上班", () => {
  const cals = [{ id: "sat", name: "周六班", week: [0, 1, 1, 1, 1, 1, 1] }];
  const a = T({ name: "A", start: "2026-03-06", dur: 2, cal: "c:sat" }); // 周五起
  setup([a], { cals }); ctx.scheduleAll();
  eq(ctx.taskEnd(a), "2026-03-07", "A.end");
});
test("德国日历残留：旧数据 mode=DE 应归一为 CN", () => {
  const c = ctx.WORKCAL.norm({ mode: "DE", holidays: {}, makeup: {} });
  eq(c.mode, "CN", "norm(DE).mode");
});
test("德国日历残留：isWork 直接传 DE 不应再按德国假日判定", () => {
  const c = { mode: "DE", holidays: {}, makeup: {} };
  // 2026-05-01 周五，德国劳动节；已移除德国日历后应为工作日
  eq(ctx.WORKCAL.isWork("2026-05-01", c), true, "isWork DE 05-01");
});

// ================= 循环依赖 =================
test("循环依赖：仅环成员标 cyclic，下游不标", () => {
  const a = T({ name: "A" }), b = T({ name: "B" }), c = T({ name: "C" }), d = T({ name: "D" });
  a.deps = [dep(c)]; b.deps = [dep(a)]; c.deps = [dep(b)]; d.deps = [dep(c)];
  setup([a, b, c, d]);
  const r = ctx.topoSort(ctx.state.tasks);
  eq(r.cyclic.slice().sort().join(","), [a.id, b.id, c.id].sort().join(","), "cyclic 集合");
});
test("循环依赖：给出警告且环外任务正常排程", () => {
  const a = T({ name: "A" }), b = T({ name: "B", deps: [dep(a)] });
  a.deps = [dep(b)];
  const e = T({ name: "E", start: "2026-03-02", dur: 2 });
  const f = T({ name: "F", deps: [dep(e)] });
  setup([a, b, e, f]); ctx.scheduleAll();
  ok(ctx._toasts.length > 0, "应有循环警告 toast");
  eq(f.start, "2026-03-04", "F.start");
});
test("自依赖应被识别为循环并警告", () => {
  const a = T({ name: "A" }); a.deps = [dep(a)];
  setup([a]); ctx.scheduleAll();
  ok(ctx._toasts.length > 0, "自依赖应警告");
});
test("依赖摘要（分组）任务应驱动后续（MS Project 允许）", () => {
  const g = T({ name: "G", type: "group", start: "", dur: 0 });
  const a = T({ name: "A", group: g.id, start: "2026-03-02", dur: 5 });
  const b = T({ name: "B", deps: [dep(g)] });
  setup([g, a, b]); ctx.scheduleAll();
  eq(b.start, "2026-03-09", "B.start"); // 分组 03-02..03-06
});

// ================= 约束 =================
test("SNET：不得早于约束日开始", () => {
  const a = T({ name: "A" });
  const b = T({ name: "B", deps: [dep(a)], cons: "SNET", consDate: "2026-03-16" });
  setup([a, b]); ctx.scheduleAll(); eq(b.start, "2026-03-16", "B.start");
});
test("FNET：不得早于约束日完成", () => {
  const b = T({ name: "B", dur: 3, cons: "FNET", consDate: "2026-03-13" });
  setup([b]); ctx.scheduleAll(); eq(ctx.taskEnd(b), "2026-03-13", "B.end");
});
test("MSO：必须开始于约束日（无视前置）", () => {
  const a = T({ name: "A" });
  const b = T({ name: "B", deps: [dep(a)], cons: "MSO", consDate: "2026-03-04" });
  setup([a, b]); ctx.scheduleAll(); eq(b.start, "2026-03-04", "B.start");
});
test("SNLT 为柔性约束：前置更晚时依赖优先、不得反向违反 FS", () => {
  const a = T({ name: "A" }); // 03-02..03-06
  const b = T({ name: "B", deps: [dep(a)], cons: "SNLT", consDate: "2026-03-04" });
  setup([a, b]); ctx.scheduleAll();
  eq(b.start, "2026-03-09", "B.start（FS 要求）");
});
test("ALAP：推迟到不影响后续的最晚位置", () => {
  const a = T({ name: "A", dur: 3, cons: "ALAP" });
  const b = T({ name: "B", dur: 1, cons: "SNET", consDate: "2026-03-16", deps: [dep(a)] });
  setup([a, b]); ctx.scheduleAll();
  eq(a.start, "2026-03-11", "A.start"); // A 11,12,13 -> B 16
});
test("ALAP 不得违反自身 FF 前置约束", () => {
  const p = T({ name: "P", dur: 10 }); // 03-02..03-13
  const t = T({ name: "T", dur: 3, cons: "ALAP", deps: [dep(p, "FF", 0)] });
  const s = T({ name: "S", dur: 1, cons: "SNET", consDate: "2026-03-23", deps: [dep(t)] });
  setup([p, t, s]); ctx.scheduleAll();
  eq(ctx.taskEnd(t), "2026-03-13", "T.end（FF 要求）");
});

// ================= 关键路径 / 浮时 =================
test("总浮时：并行短链浮时正确", () => {
  const a = T({ name: "A", dur: 5 }), b = T({ name: "B", dur: 5, deps: [dep(a)] });
  const c = T({ name: "C", dur: 3 });
  const d = T({ name: "D", dur: 1, deps: [dep(b), dep(c)] });
  setup([a, b, c, d]); ctx.scheduleAll();
  eq(ctx.floatMap[a.id], 0, "A float");
  eq(ctx.floatMap[c.id], 7, "C float"); // LS 03-11 vs ES 03-02
});
test("SF 依赖下前置总浮时（SF 约束的是前置开始）", () => {
  const a = T({ name: "A", dur: 5 });                    // 03-02..03-06
  const b = T({ name: "B", dur: 5, deps: [dep(a, "SF", 9)] }); // B 完成>=03-13, B 03-09..03-13
  setup([a, b]); ctx.scheduleAll();
  eq(b.start, "2026-03-09", "B.start");
  eq(ctx.floatMap[a.id], 0, "A float（SF+9 恰好卡住，应为关键）");
});
test("期限 deadline 应参与总浮时（可为负）", () => {
  const a = T({ name: "A", dur: 5, deadline: "2026-03-04" });
  const x = T({ name: "X", dur: 10 }); // 项目完成 03-13
  setup([a, x]); ctx.scheduleAll();
  eq(ctx.floatMap[a.id], -2, "A float");
});
test("停用任务不应撑大项目完成日/他人浮时", () => {
  const a = T({ name: "A", dur: 5 });
  const z = T({ name: "Z", dur: 20, inactive: true });
  setup([a, z]); ctx.scheduleAll();
  eq(ctx.floatMap[a.id], 0, "A float");
});

// ================= 资源冲突 / 平衡 =================
test("资源过度分配可被 usageData 检出", () => {
  const res = [{ id: "r1", name: "张三", type: "work", maxUnits: 100, rate: 0 }];
  const a = T({ name: "A", owner: "张三", dur: 5 });
  const b = T({ name: "B", owner: "张三", dur: 5 });
  setup([a, b], { resources: res }); ctx.scheduleAll();
  const u = ctx.usageData();
  eq(u.res["张三"]["2026-03-02"].u, 200, "03-02 单位合计");
});
test("资源平衡：并行同资源任务被错开", () => {
  const res = [{ id: "r1", name: "张三", type: "work", maxUnits: 100, rate: 0 }];
  const a = T({ name: "A", owner: "张三", dur: 5 });
  const b = T({ name: "B", owner: "张三", dur: 5 });
  setup([a, b], { resources: res });
  ctx.levelResources();
  const starts = [a.start, b.start].sort();
  eq(starts[0], "2026-03-02", "先行任务开始");
  eq(starts[1], "2026-03-09", "被推迟任务开始");
});
test("资源平衡：单任务单位超过最大单位时应报告无法解决", () => {
  const res = [{ id: "r1", name: "张三", type: "work", maxUnits: 100, rate: 0 }];
  const a = T({ name: "A", owner: "张三[150%]", dur: 5 });
  setup([a], { resources: res });
  ctx.levelResources();
  ok(ctx._toasts.some((m) => /over|无法|超|unresolv/i.test(m)),
     "应有无法平衡的提示，实际 toasts=" + JSON.stringify(ctx._toasts));
});
test("资源平衡不得违反 MSO 硬约束", () => {
  const res = [{ id: "r1", name: "张三", type: "work", maxUnits: 100, rate: 0 }];
  const a = T({ name: "A", owner: "张三", dur: 5 });
  const b = T({ name: "B", owner: "张三", dur: 5, cons: "MSO", consDate: "2026-03-02" });
  setup([a, b], { resources: res });
  ctx.levelResources();
  eq(b.start, "2026-03-02", "B.start（MSO）");
});

// ================= 基线 =================
test("基线快照记录开始/完成/成本/工期", () => {
  const a = T({ name: "A", dur: 5, fixedCost: 1000 });
  setup([a]); ctx.scheduleAll(); ctx.saveBaseline();
  const bl = ctx.state.baseline;
  eq(bl.length, 1, "基线条数");
  eq(bl[0].start, "2026-03-02", "基线开始");
  eq(bl[0].end, "2026-03-06", "基线完成");
  eq(bl[0].cost, 1000, "基线成本");
});
test("基线偏差：任务推迟后 variance 为正", () => {
  const a = T({ name: "A", dur: 5 });
  setup([a]); ctx.scheduleAll(); ctx.saveBaseline();
  a.start = "2026-03-04"; ctx.scheduleAll();
  eq(ctx.varianceOf(a), 2, "variance");
});
test("基线 0-10 共 11 套应可并存（MS Project）", () => {
  const a = T({ name: "A" });
  setup([a]); ctx.scheduleAll();
  for (let i = 1; i <= 10; i++) { ctx.state.baseIdx = i; ctx.saveBaseline(); }
  eq(Object.keys(ctx.state.baselines).length, 10, "baselines 1-10 套数");
});

// ================= 实际进度 / EVM =================
test("实际开始固定开始日，后续按计划完成驱动", () => {
  const a = T({ name: "A", dur: 5, actStart: "2026-03-04", progress: 40 });
  const b = T({ name: "B", deps: [dep(a)] });
  setup([a, b]); ctx.scheduleAll();
  eq(a.start, "2026-03-04", "A.start");
  eq(b.start, "2026-03-11", "B.start"); // A 04,05,06,09,10
});
test("实际完成决定实际工期", () => {
  const a = T({ name: "A", dur: 5, actStart: "2026-03-02", actFinish: "2026-03-10", progress: 100 });
  setup([a]); ctx.scheduleAll();
  eq(a.dur, 7, "A.dur");
});
test("进度落后时剩余工期应从状态日期重排并推迟后续", () => {
  // A 计划 03-02 起 10 天（至 03-13）；状态日期 03-11 时仅完成 50%，
  // 剩余 5 天应从状态日期后排，完成约 03-18，后续随之推迟。
  const a = T({ name: "A", dur: 10, actStart: "2026-03-02", progress: 50 });
  const b = T({ name: "B", deps: [dep(a)] });
  setup([a, b], { statusDate: "2026-03-11" }); ctx.scheduleAll();
  ok(b.start > "2026-03-16", "B.start 应晚于原计划 03-16，实际 " + b.start);
});
test("完成% 100 自动填实际完成", () => {
  const a = T({ name: "A", dur: 5 });
  setup([a]); ctx.scheduleAll();
  ctx.trackEdit(a, "progress", "100");
  eq(a.actFinish, "2026-03-06", "actFinish");
});
test("EVM：PV/EV 按基线与进度计算", () => {
  const a = T({ name: "A", dur: 10, fixedCost: 10000, progress: 50 });
  setup([a], { statusDate: "2026-03-06" }); ctx.scheduleAll(); ctx.saveBaseline();
  const v = ctx.taskEVM(a, ctx.baselineMap(), ctx.statusDate());
  eq(Math.round(v.bac), 10000, "BAC");
  eq(Math.round(v.ev), 5000, "EV");
  eq(Math.round(v.pv), 5000, "PV"); // 状态日期为第 5/10 天
});
test("EVM：实际成本 AC 应取录入的实际成本而非成本×进度", () => {
  const a = T({ name: "A", dur: 10, fixedCost: 10000, progress: 50 });
  setup([a], { statusDate: "2026-03-06" }); ctx.scheduleAll(); ctx.saveBaseline();
  ctx.trackEdit(a, "actCost", "7000");
  const v = ctx.taskEVM(a, ctx.baselineMap(), ctx.statusDate());
  eq(Math.round(v.ac), 7000, "AC");
  ok(Math.abs(v.cpi - 5000 / 7000) < 0.01, "CPI 应为 EV/AC，实际 " + v.cpi);
});

// ================= 按小时排程 =================
test("按小时 FS+0：前置上午完成，后续下午开始", () => {
  const a = T({ name: "A", dur: 0.5, startH: 0 });
  const b = T({ name: "B", dur: 0.5, deps: [dep(a)] });
  setup([a, b], { unit: "hour" }); ctx.scheduleAll();
  eq(b.start, "2026-03-02", "B.start"); eq(b.startH, 4, "B.startH");
});
test("按小时 FS 跨周末：周五全天任务的后续周一开始", () => {
  const a = T({ name: "A", dur: 1, start: "2026-03-06", startH: 0 });
  const b = T({ name: "B", dur: 0.5, deps: [dep(a)] });
  setup([a, b], { unit: "hour" }); ctx.scheduleAll();
  eq(b.start, "2026-03-09", "B.start"); eq(b.startH, 0, "B.startH");
});

// ================= 数据校验 =================
test("非法日期 2026-02-31 应被拒绝而非滚动到 3 月", () => {
  eq(ctx.parseD("2026-02-31"), null, "parseD(2026-02-31)");
});
test("依赖文本解析：3FS,5SS+2d（行号映射）", () => {
  const a = T({ name: "A" }), b = T({ name: "B" }), c = T({ name: "C" });
  setup([a, b, c]);
  const ds = ctx.parseDepsText("1FS,2SS+2d");
  eq(ds.length, 2, "依赖数");
  eq(ds[0].id, a.id, "第一条 id"); eq(ds[1].type, "SS", "第二条类型"); eq(ds[1].lag, 2, "第二条 lag");
});


// ================= 修复回归（2026-12-30 四批） =================
test("百分比 lag 参与排程：FS+50%（前置 4 天 → 滞后 2 天）", () => {
  const a = T({ name: "A", dur: 4 }); // 03-02..03-05
  const b = T({ name: "B", deps: [{ id: a.id, type: "FS", lag: 0, lagPct: 50 }] });
  setup([a, b]); ctx.scheduleAll();
  eq(b.start, "2026-03-10", "B.start");
});
test("自然日 lag：FS+2ed 按日历日而非工作日", () => {
  const a = T({ name: "A", dur: 5 }); // 完成 03-06 周五
  const b = T({ name: "B", deps: [{ id: a.id, type: "FS", lag: 2, lagElapsed: true }] });
  setup([a, b]); ctx.scheduleAll();
  eq(b.start, "2026-03-09", "B.start"); // 03-06 +1+2 自然日 = 03-09
  const ds = ctx.parseDepsText("1FS+2ed");
  eq(ds[0].lagElapsed, true, "lagElapsed 解析");
});
test("依赖文本无法解析的 token 被记录而非静默丢弃", () => {
  const a = T({ name: "A" }), b = T({ name: "B" });
  setup([a, b]);
  const ds = ctx.parseDepsText("1FS,xyz,2SS");
  eq(ds.length, 2, "有效依赖数");
  eq(ctx._depParseErrs.join(","), "xyz", "错误 token");
});
test("百分比 lag 文本往返：depsToText 输出 +50%", () => {
  const a = T({ name: "A" }), b = T({ name: "B" });
  setup([a, b]);
  eq(ctx.depsToText([{ id: a.id, type: "FS", lag: 0, lagPct: 50 }]), "1FS+50%", "depsToText");
});
test("FNLT 柔性约束：依赖优先并标记冲突", () => {
  const a = T({ name: "A" }); // 03-02..03-06
  const b = T({ name: "B", dur: 3, deps: [dep(a)], cons: "FNLT", consDate: "2026-03-10" });
  setup([a, b]); ctx.scheduleAll();
  eq(b.start, "2026-03-09", "B.start（FS 要求，完成 03-11 晚于 FNLT）");
  eq(ctx.consConflictMap[b.id], 1, "冲突标记");
});
test("SNLT 无前置时把任务提前到约束日", () => {
  const b = T({ name: "B", start: "2026-03-16", cons: "SNLT", consDate: "2026-03-11" });
  setup([b]); ctx.scheduleAll();
  eq(b.start, "2026-03-11", "B.start");
});
test("SNLT 参与浮时：LF 被约束压住", () => {
  const a = T({ name: "A", dur: 5, cons: "SNLT", consDate: "2026-03-02" });
  const x = T({ name: "X", dur: 10 });
  setup([a, x]); ctx.scheduleAll();
  eq(ctx.floatMap[a.id], 0, "A float");
});
test("MSO + 期限已过：浮时为负", () => {
  const a = T({ name: "A", dur: 5, cons: "MSO", consDate: "2026-03-09", deadline: "2026-03-11" });
  const x = T({ name: "X", dur: 15 });
  setup([a, x]); ctx.scheduleAll();
  eq(ctx.floatMap[a.id], -2, "A float");
});
test("ALAP 不得违反期限", () => {
  const t = T({ name: "T", dur: 3, cons: "ALAP", deadline: "2026-03-13" });
  const s2 = T({ name: "S", dur: 1, cons: "SNET", consDate: "2026-03-23", deps: [dep(t)] });
  setup([t, s2]); ctx.scheduleAll();
  eq(ctx.taskEnd(t), "2026-03-13", "T.end（期限）");
});
test("ALAP 不得违反自身 SF 前置", () => {
  const p = T({ name: "P", dur: 10 }); // 开始 03-02
  const t = T({ name: "T", dur: 3, cons: "ALAP", deps: [dep(p, "SF", 9)] }); // 完成 = 03-13
  const s2 = T({ name: "S", dur: 1, cons: "SNET", consDate: "2026-03-23", deps: [dep(t)] });
  setup([p, t, s2]); ctx.scheduleAll();
  eq(ctx.taskEnd(t), "2026-03-13", "T.end（SF 要求）");
});
test("循环下游标 blocked 且日期冻结", () => {
  const a = T({ name: "A" }), b = T({ name: "B" });
  a.deps = [dep(b)]; b.deps = [dep(a)];
  const d = T({ name: "D", start: "2026-03-16", deps: [dep(b)] });
  setup([a, b, d]);
  const r = ctx.topoSort(ctx.state.tasks);
  eq(r.blocked.join(","), d.id, "blocked 集合");
  ctx.scheduleAll();
  eq(d.start, "2026-03-16", "D.start 冻结");
  eq(ctx.blockedMap[d.id], 1, "blocked 标记");
});
test("自依赖进入 cyclic 集合", () => {
  const a = T({ name: "A" }); a.deps = [dep(a)];
  setup([a]);
  const r = ctx.topoSort(ctx.state.tasks);
  ok(r.cyclic.indexOf(a.id) >= 0, "cyclic 应含自依赖任务");
});
test("摘要任务 SS/FF 依赖按分组跨度驱动", () => {
  const g = T({ name: "G", type: "group", start: "", dur: 0 });
  const a = T({ name: "A", group: g.id, start: "2026-03-04", dur: 3 }); // 03-04..03-06
  const b = T({ name: "B", deps: [dep(g, "SS", 0)] });
  const c = T({ name: "C", dur: 2, deps: [dep(g, "FF", 0)] });
  setup([g, a, b, c]); ctx.scheduleAll();
  eq(b.start, "2026-03-04", "B.start（分组开始）");
  eq(ctx.taskEnd(c), "2026-03-06", "C.end（分组完成）");
});
test("任务日历参与浮时反向计算", () => {
  const cals = [{ id: "sat", name: "周六班", week: [0, 1, 1, 1, 1, 1, 1] }];
  const a = T({ name: "A", start: "2026-03-06", dur: 2, cal: "c:sat" }); // 周五+周六
  const b = T({ name: "B", dur: 1, deps: [dep(a)] });
  setup([a, b], { cals }); ctx.scheduleAll();
  eq(b.start, "2026-03-09", "B.start");
  eq(ctx.floatMap[a.id], 0, "A float（按周六班日历）");
});
test("停用任务不计资源占用与预警", () => {
  const res = [{ id: "r1", name: "张三", type: "work", maxUnits: 100, rate: 0 }];
  const a = T({ name: "A", owner: "张三", dur: 5 });
  const b = T({ name: "B", owner: "张三", dur: 5, inactive: true });
  setup([a, b], { resources: res }); ctx.scheduleAll();
  eq(ctx.usageData().res["张三"]["2026-03-02"].u, 100, "单位合计");
  ctx.computeResWarn();
  eq(Object.keys(ctx.resOverMap).length, 0, "无过度分配");
});
test("maxUnits=0 不被当成 100", () => {
  const res = [{ id: "r1", name: "张三", type: "work", maxUnits: 0, rate: 0 }];
  const a = T({ name: "A", owner: "张三", dur: 5 });
  setup([a], { resources: res }); ctx.scheduleAll();
  ctx.computeResWarn();
  ok(ctx.resOverMap["张三"] > 0, "应报过度分配");
});
test("资源平衡不得违反 MFO 硬约束", () => {
  const res = [{ id: "r1", name: "张三", type: "work", maxUnits: 100, rate: 0 }];
  const a = T({ name: "A", owner: "张三", dur: 5 });
  const b = T({ name: "B", owner: "张三", dur: 5, cons: "MFO", consDate: "2026-03-06" });
  setup([a, b], { resources: res });
  ctx.levelResources();
  eq(b.start, "2026-03-02", "B.start（MFO 03-06）");
  eq(a.start, "2026-03-09", "A.start 被推迟");
});
test("资源平衡报告固定任务冲突", () => {
  const res = [{ id: "r1", name: "张三", type: "work", maxUnits: 100, rate: 0 }];
  const a = T({ name: "A", owner: "张三", dur: 5, manual: true });
  const b = T({ name: "B", owner: "张三", dur: 5, manual: true });
  setup([a, b], { resources: res });
  const r = ctx.levelResources();
  ok(r.unresolved.length > 0, "unresolved 应非空");
  ok(ctx._toasts.some((m) => /levelUnresolved/.test(m)), "应有无法解决提示");
});
test("实际成本清空后 EVM 回退估算；实际工时落库", () => {
  const a = T({ name: "A", dur: 10, fixedCost: 10000, progress: 50 });
  setup([a], { statusDate: "2026-03-06" }); ctx.scheduleAll(); ctx.saveBaseline();
  ctx.trackEdit(a, "actCost", "7000");
  eq(a.actCost, 7000, "actCost 落库");
  ctx.trackEdit(a, "actCost", "");
  eq(a.actCost, undefined, "actCost 清空");
  eq(Math.round(ctx.taskEVM(a, ctx.baselineMap(), ctx.statusDate()).ac), 5000, "AC 回退估算");
  ctx.trackEdit(a, "actWork", "30h");
  eq(a.actWork, 30, "actWork 落库");
});
test("未设置状态日期时剩余工期不重排", () => {
  const a = T({ name: "A", dur: 10, actStart: "2026-03-02", progress: 50 });
  const b = T({ name: "B", deps: [dep(a)] });
  setup([a, b]); ctx.scheduleAll();
  eq(b.start, "2026-03-16", "B.start（原计划）");
});
test("剩余工期只推迟不提前", () => {
  const a = T({ name: "A", dur: 10, actStart: "2026-03-02", progress: 90 });
  const b = T({ name: "B", deps: [dep(a)] });
  setup([a, b], { statusDate: "2026-03-04" }); ctx.scheduleAll();
  eq(ctx.taskEnd(a), "2026-03-13", "A.end 不提前");
  eq(b.start, "2026-03-16", "B.start");
});
test("parseD 拒绝非法月日、接受闰日", () => {
  eq(ctx.parseD("2026-13-01"), null, "13 月");
  eq(ctx.parseD("2026-02-29"), null, "非闰年 2-29");
  eq(ctx.fmtD(ctx.parseD("2024-02-29")), "2024-02-29", "闰年 2-29");
});
test("sanitizeState 防注入：id 重映射、颜色/链接清洗、依赖跟随", () => {
  const evil = '\"><svg onload=alert(1)>';
  const d = ctx.sanitizeState({ seq: 100, tasks: [
    { id: evil, name: "A", type: "task", start: "2026-03-02", dur: 5, color: "red}</style><script>", link: { url: "java\tscript:alert(1)", text: "x" }, deps: [] },
    { id: "t2", name: "B", type: "task", start: "2026-02-31", dur: 3, deps: [{ id: evil, type: "FS", lag: 0 }] },
    { id: "t2", name: "C", type: "task", start: "2026-03-02", dur: 1, deps: [] },
  ], resources: [{ id: evil, name: "张三", maxUnits: 100 }] });
  ok(/^[A-Za-z0-9_-]+$/.test(d.tasks[0].id), "id 白名单");
  eq(d.tasks[0].color, "", "颜色清洗");
  eq(d.tasks[0].link, undefined, "链接清洗");
  eq(d.tasks[1].start, "", "非法日期清空");
  eq(d.tasks[1].deps[0].id, d.tasks[0].id, "依赖跟随重映射");
  ok(d.tasks[2].id !== "t2", "重复 id 重映射");
  ok(/^[A-Za-z0-9_-]+$/.test(d.resources[0].id), "资源 id 白名单");
  eq(ctx.sanitizeState({ tasks: "nope" }), null, "结构非法返回 null");
});
test("safeLinkUrl 协议白名单", () => {
  eq(ctx.safeLinkUrl("javascript:alert(1)"), "", "javascript:");
  eq(ctx.safeLinkUrl("data:text/html,<script>"), "", "data:");
  eq(ctx.safeLinkUrl("vbscript:x"), "", "vbscript:");
  eq(ctx.safeLinkUrl("https://example.com/a"), "https://example.com/a", "https");
  eq(ctx.safeLinkUrl("example.com/a"), "https://example.com/a", "域名补 https");
  eq(ctx.safeLinkUrl("mailto:a@b.com"), "mailto:a@b.com", "mailto");
});
test("CSV 公式注入转义", () => {
  eq(ctx.csvEscapeCell("=2+2"), "\"'=2+2\"", "等号开头");
  eq(ctx.csvEscapeCell(" @cmd"), "\"' @cmd\"", "空白后 @");
  eq(ctx.csvEscapeCell("abc"), "\"abc\"", "普通文本");
  eq(ctx.csvEscapeCell(-5), "\"-5\"", "负数不转义");
  eq(ctx.csvEscapeCell('a"b'), "\"a\"\"b\"", "引号转义");
});
test("编号基线超过 10 套才瘦身最旧", () => {
  const a = T({ name: "A" });
  setup([a]); ctx.scheduleAll();
  for (let i = 1; i <= 11; i++) { ctx.state.baselines[i] = []; ctx.state.baseDates[i] = "2026-01-" + String(i).padStart(2, "0"); }
  eq(ctx.pruneBaselines("11"), true, "应瘦身");
  eq(Object.keys(ctx.state.baselines).length, 10, "剩 10 套");
  eq(ctx.state.baselines[1], undefined, "最旧被删");
});

console.log("\n==== 汇总：通过 " + pass + " / 失败 " + fail + " / 共 " + (pass + fail) + " ====");
if (failures.length) {
  console.log("失败清单：");
  failures.forEach((f, i) => console.log("  " + (i + 1) + ". " + f));
}
process.exit(fail ? 1 : 0);
