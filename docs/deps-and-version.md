# 依赖与版本维护说明（2026-12-27）

## 现状评估
- fastify 4.26.0、axios 1.6.7、cheerio 1.0.0-rc.12、eslint 8.57、esbuild 0.20.1 均偏旧，
  但都在正常工作；一次性大升级风险高（Fastify 5 / cheerio 1.0 正式版 / ESLint 9 都有破坏性变更）。
- 本地无 node_modules 时无法更新 package-lock，盲改 package.json 版本号会让 `npm ci` 直接失败，
  因此本轮不盲升依赖，只定小步路线。

## 小步升级路线（每步一个 PR，跑通 test+lint+config 检查再合）
1. axios 1.6.7 → 1.x 最新（同大版本，风险最低；注意 req.js 的 agent/signal 用法回归）。
2. esbuild 0.20 → 0.24+（构建工具，回归 dist 体积与启动）。
3. cheerio rc.12 → 1.0 正式版（回归各 spider 的选择器解析）。
4. fastify 4.26 → 4.x 最新补丁；Fastify 5 单独评估（插件 API 变更）。
5. eslint 8 → 9（flat config 迁移，单独 PR）。

每步在有 node_modules 的环境执行 `npm update <pkg>` 后提交 package.json + package-lock.json，
并跑 `npm test && npm run lint && npm run check:config-sites && npm run check:config-contracts`。

## 版本同步
- 发行版本号以发版流程（tools/sync-package.mjs 回写目标包 package.json）为准；
  仓库内 package.json 的 version 仅作占位，不与发行版强绑定，避免每次发版改仓库文件触发自动构建。
- 若要强绑定：在发版脚本里同步回写本仓库 package.json 并单独提交，勿与功能 PR 混在一起。

## CI
- PR 检查 workflow 已备好（test+lint+config 检查），因 GitHub 集成无 workflow 写权限，
  需仓库所有者手动放到 `.github/workflows/ci-pr-check.yml`。
