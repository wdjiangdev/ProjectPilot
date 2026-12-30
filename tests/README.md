# ProjectPilot 排程引擎测试

无依赖，Node >= 18。

## 运行

整合进仓库后（假设本目录为 `<repo>/tests/`）：

```sh
node tests/scheduling-engine.test.mjs
```

仓库不在默认位置时：

```sh
PP_REPO=/path/to/ProjectPilot node tests/scheduling-engine.test.mjs
```

退出码：全部通过 `0`；有失败 `1`，可直接进 CI。

## 原理与路径假设

- 测试按函数名从仓库根目录 `index.html` 抽取真实排程函数源码（大括号配平扫描），
  与根目录 `workcal.js` 一起在 `node:vm` 上下文中求值，注入 `state` / `cal` /
  `toast` / `confirm` 等桩。不复制实现逻辑，测的是仓库当前代码。
- 函数改名或删除时套件直接报错并指出函数名，提醒同步更新抽取清单（文件顶部 `FNS`）。
- 已知覆盖缺口：`index.html` 后段对 `withCal`/`taskCost`/`taskEVM`/`trackEdit`
  的 monkey-patch（资源日历、分时费率/累算、实际工时联动进度）不在抽取范围内，
  资源日历对排程的影响未覆盖；DOM 渲染、多标签 storage、导入文件对话框、
  Agile/OEM 页面交互靠代码审查与语法检查，未做自动化测试。

## 期望值语义来源

- MS Project 自动计划任务语义：标准日历周一至周五、每天 8 小时；
  FS 滞后 0 = 后续在前置完成后的下一个工作时段开始；
  SNLT/FNLT 为柔性约束（前置关系优先，违反时提示而非反向违反依赖）；
  deadline 参与总浮时；总浮时 <= 0 为关键任务；基线 0–10 共 11 套；
  百分比 lag（如 `FS+50%`）按前置工期比例。
- 中国节假日/调休：`workcal.js` 内置 2026 年国务院安排
  （春节 02-15–02-23、02-14/02-28 调休；国庆 10-01–10-07、10-10 调休）。

## 结果

- 审计时 commit `cbc82fd8d22a16194508c9b0029aa79df7533547`（2026-12-30）：
  **38 通过 / 16 失败 / 共 54**。
- 四批修复后（基线 `23a7d69b7d1b0ce59108cf37ff726e970eeb27f6`）：
  **80 通过 / 0 失败 / 共 80**（原 54 条全过，新增 26 条修复回归）。
  原用例期望未改动；语义取舍见修复报告。
