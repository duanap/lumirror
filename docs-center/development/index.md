---
title: "开发概览"
description: "Lumirror 开发栈、测试入口和架构演进原则。"
---

# 开发概览

## 技术栈

- Vue 3
- TypeScript
- Vite
- Element Plus
- Node.js
- SQLite
- PM2
- Nginx

## 本地开发

```bash
npm ci
npm run dev:api
npm run dev
```

文档中心：

```bash
npm run docs:dev
```

## 文档构建

```bash
npm run docs:validate
npm run docs:build
```

生成目录为 `docs-dist/`，该目录是构建产物，不提交 Git。

## 架构演进原则

Backend R2 不是重写后端。目标是在保持现有业务行为、历史数据和 API contract 的前提下，把正常业务逐步从 Snapshot 整库写迁移到 Direct SQLite Repository 和短事务。


v1.6 的本地 API 已使用原生 Node 实现。Node 最低 22.16；本地演示账号和初始密码见仓库 README，生产不会使用本地默认凭证。文档工具和浏览器测试依赖通过 package-lock.json 锁定。

新增回归入口：`npm run test:hardening` 和 `npm run test:e2e`。浏览器测试服务已构建的前端及真实应用后端，数据库和数据均为独立合成 fixture。测试不能改写服务响应来迁就旧断言。
