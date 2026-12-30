/* workcal.js — 计划页与执行页共用的工作日历（window.WORKCAL）
   mode: "CN" 中国（周末 + 法定节假日 + 调休） | "WE" 仅周末 | "OFF" 自然日（德国日历已于 2026-10-11 移除，旧数据 DE 归一为 CN）
   cal = { mode, holidays:{ "YYYY-MM-DD": 名称 }, makeup:{ "YYYY-MM-DD": 1 } }
   holidays / makeup 是可编辑层：CN 模式默认预填国务院公布的节假日；任何模式下都可追加自定义放假/补班。 */
(function (root) {
  "use strict";
  var KEY = "gantt-workcal";
  var CN = {
    2023: {
      hol: [["2022-12-31", "2023-01-02", "元旦"], ["2023-01-21", "2023-01-27", "春节"], ["2023-04-05", "2023-04-05", "清明"], ["2023-04-29", "2023-05-03", "劳动节"],
            ["2023-06-22", "2023-06-24", "端午"], ["2023-09-29", "2023-10-06", "中秋国庆"]],
      mk: ["2023-01-28", "2023-01-29", "2023-04-23", "2023-05-06", "2023-06-25", "2023-10-07", "2023-10-08"]
    },
    2024: {
      hol: [["2024-01-01", "2024-01-01", "元旦"], ["2024-02-10", "2024-02-17", "春节"], ["2024-04-04", "2024-04-06", "清明"], ["2024-05-01", "2024-05-05", "劳动节"],
            ["2024-06-10", "2024-06-10", "端午"], ["2024-09-15", "2024-09-17", "中秋"], ["2024-10-01", "2024-10-07", "国庆"]],
      mk: ["2024-02-04", "2024-02-18", "2024-04-07", "2024-04-28", "2024-05-11", "2024-09-14", "2024-09-29", "2024-10-12"]
    },
    2025: {
      hol: [["2025-01-01", "2025-01-01", "元旦"], ["2025-01-28", "2025-02-04", "春节"], ["2025-04-04", "2025-04-06", "清明"], ["2025-05-01", "2025-05-05", "劳动节"],
            ["2025-05-31", "2025-06-02", "端午"], ["2025-10-01", "2025-10-08", "国庆中秋"]],
      mk: ["2025-01-26", "2025-02-08", "2025-04-27", "2025-09-28", "2025-10-11"]
    },
    2026: {
      hol: [["2026-01-01", "2026-01-03", "元旦"], ["2026-02-15", "2026-02-23", "春节"], ["2026-04-04", "2026-04-06", "清明"], ["2026-05-01", "2026-05-05", "劳动节"],
            ["2026-06-19", "2026-06-21", "端午"], ["2026-09-25", "2026-09-27", "中秋"], ["2026-10-01", "2026-10-07", "国庆"]],
      mk: ["2026-01-04", "2026-02-14", "2026-02-28", "2026-05-09", "2026-09-20", "2026-10-10"]
    },
    2027: {
      hol: [["2027-01-01", "2027-01-03", "元旦"], ["2027-02-05", "2027-02-13", "春节"], ["2027-04-03", "2027-04-05", "清明"], ["2027-05-01", "2027-05-05", "劳动节"],
            ["2027-06-09", "2027-06-09", "端午"], ["2027-09-15", "2027-09-15", "中秋"], ["2027-10-01", "2027-10-07", "国庆"]],
      mk: ["2027-01-31", "2027-02-14", "2027-05-08", "2027-09-26", "2027-10-09"]
    }
  };
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function iso(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function parse(s) { var p = String(s).split("-"); return new Date(+p[0], +p[1] - 1, +p[2]); }
  /* CN 模式的默认可编辑层 */
  function cnDefaults() {
    var h = {}, m = {};
    Object.keys(CN).forEach(function (y) {
      CN[y].hol.forEach(function (r) { var d = parse(r[0]), e = parse(r[1]), g = 0; while (d <= e && g++ < 60) { h[iso(d)] = r[2]; d.setDate(d.getDate() + 1); } });
      CN[y].mk.forEach(function (s) { m[s] = 1; });
    });
    return { holidays: h, makeup: m };
  }
  function defaults(mode) {
    mode = mode || "CN";
    var c = mode === "CN" ? cnDefaults() : { holidays: {}, makeup: {} };
    c.mode = mode; c.years = Object.keys(CN).map(String); return c;
  }
  function norm(c) {
    if (!c || typeof c !== "object") return defaults("CN");
    var mode = { CN: 1, WE: 1, OFF: 1 }[c.mode] ? c.mode : "CN"; /* 德国日历已移除（2026-10-11），旧数据 DE → CN */
    var mk = c.makeup || {};
    if (Array.isArray(mk)) { var o = {}; mk.forEach(function (s) { o[s] = 1; }); mk = o; }
    var out = { mode: mode, holidays: c.holidays && typeof c.holidays === "object" ? c.holidays : {}, makeup: mk, years: Array.isArray(c.years) ? c.years.slice() : null };
    /* 新内置年份（如 2023–2025、以后的 2027）自动并入已保存的中国日历；已并入过的年份不再覆盖用户修改 */
    if (!out.years) out.years = Object.keys(out.holidays).some(function (k) { return k.slice(0, 4) === "2026"; }) ? ["2026"] : [];
    if (mode === "CN") Object.keys(CN).forEach(function (y) {
      if (out.years.indexOf(String(y)) >= 0) return;
      /* 正式年份到来时，先删掉该年的「暂定」假日 */
      if (!/p$/.test(y)) Object.keys(out.holidays).forEach(function (k) { if (k.slice(0, 4) === String(y) && /暂定/.test(out.holidays[k])) delete out.holidays[k]; });
      CN[y].hol.forEach(function (r) { var d = parse(r[0]), e = parse(r[1]); while (d <= e) { var k = iso(d); if (!(k in out.holidays) && !out.makeup[k]) out.holidays[k] = r[2]; d.setDate(d.getDate() + 1); } });
      CN[y].mk.forEach(function (s) { if (!(s in out.holidays)) out.makeup[s] = 1; });
      out.years.push(String(y));
    });
    return out;
  }
  function load() {
    try { var s = root.localStorage.getItem(KEY); if (s) return norm(JSON.parse(s)); } catch (e) {}
    /* 键名去版本号迁移：新 key 为空时依次从旧 key "gantt-workcal-v4"、更旧的 "gantt-workcal-v1" 复制（旧 key 保留作备份，不删除） */
    try {
      var old = root.localStorage.getItem("gantt-workcal-v4") || root.localStorage.getItem("gantt-workcal-v1");
      if (old) { root.localStorage.setItem(KEY, old); return norm(JSON.parse(old)); }
    } catch (e2) {}
    return defaults("CN");
  }
  function save(c) { try { root.localStorage.setItem(KEY, JSON.stringify({ mode: c.mode, holidays: c.holidays, makeup: Object.keys(c.makeup || {}), years: c.years || Object.keys(CN).map(String) })); return true; } catch (e) { return false; } }
  /* s: "YYYY-MM-DD" 或 Date */
  function isWork(s, c) {
    if (typeof s !== "string") s = iso(s);
    if (!c || c.mode === "OFF") return true;
    if (c.makeup[s]) return true;
    if (c.holidays[s]) return false;
    var w = parse(s).getDay(); return w !== 0 && w !== 6;
  }
  function holName(s, c) {
    if (typeof s !== "string") s = iso(s);
    if (!c || c.mode === "OFF" || c.makeup[s]) return "";
    if (c.holidays[s]) return typeof c.holidays[s] === "string" ? c.holidays[s] : "假日";
    return "";
  }
  /* 起点向后、终点向前吸附到工作日（终点早于起点时取起点） */
  function snapRange(a, b, c) {
    var s = parse(a), e = parse(b), g = 0;
    while (!isWork(s, c) && g++ < 400) s.setDate(s.getDate() + 1);
    g = 0; while (!isWork(e, c) && g++ < 400) e.setDate(e.getDate() - 1);
    if (e < s) e = new Date(s);
    return { s: iso(s), e: iso(e) };
  }
  var NOTE = {
    zh: { CN: "内置 2023–2027 年国务院节假日安排（含调休补班）；其他年份仅剔除周末，可自行补充", WE: "仅剔除周六周日", OFF: "关闭：工期按自然日计算" },
    en: { CN: "Built-in 2023–2027 China holiday schedule (incl. make-up workdays); other years exclude weekends only", WE: "Saturdays and Sundays only", OFF: "Off: durations count calendar days" },
    de: { CN: "Chinesischer Feiertagsplan 2023–2027 integriert (inkl. Nachholarbeitstage); andere Jahre nur Wochenenden", WE: "Nur Samstage und Sonntage", OFF: "Aus: Dauer in Kalendertagen" }
  };
  var LABEL = {
    zh: { CN: "中国（法定节假日+调休）", WE: "仅周末", OFF: "关闭（自然日）" },
    en: { CN: "China (holidays + make-up days)", WE: "Weekends only", OFF: "Off (calendar days)" },
    de: { CN: "China (Feiertage + Ausgleichstage)", WE: "Nur Wochenenden", OFF: "Aus (Kalendertagen)" }
  };
  root.WORKCAL = { KEY: KEY, CN: CN, defaults: defaults, norm: norm, load: load, save: save, isWork: isWork, holName: holName, snapRange: snapRange, NOTE: NOTE, LABEL: LABEL, iso: iso, parse: parse };
})(typeof window !== "undefined" ? window : globalThis);
