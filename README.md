# 和光镜鉴 Lumirror

匿名反馈 · 公平成长。Lumirror 面向企业与团队提供评价活动、邀请码、限时评价、组织权限和聚合结果。

本分支为 **v1.6.0 / Schema 5**。它从 `fac544ab988c765d44b799e6b4ae43e7fa005a6c` 的 v1.5.1 基线实施隐私与数据完整性修复；代码版本不代表生产服务器已经升级。

## 主要行为

- 普通入口使用 8 位活动链接和随机 6 位邀请码；完整邀请码只在生成时返回。数据库使用独立密钥的 HMAC 摘要。
- 限时入口使用 32 随机字节形成的 43 字符链接，区分大小写。必须主动点击开始，首次领取后绑定同一标签页保存的浏览器凭据，默认 5 分钟；重试不延长截止时间，其他浏览器不能领取同一资格。后台仅在生成或重发时展示完整链接。
- 参与者可以核对自己正在填写的分值和综合分，仅能读取自己的任务与进度，不能读取其他参与者的评分。
- 所有后台角色在活动进行中或结束未发布时都看不到实时均分、排名和趋势。活动结束或终止后，管理员或所属团队负责人可以手动发布。
- 匿名门槛在活动创建时固定，默认 3、可设为 3–100。每个目标需满足独立评价资格数量；不足门槛的值和排名为隐藏状态。具名资格按成员去重；匿名资格不能证明是不同自然人。
- 发布生成不可变快照；结果、趋势、仪表盘和统计导出读取同一快照。含隐藏目标的活动不显示可用于差分推算的全活动均分。撤回只改变可见性，再发布仍使用原快照。
- 已评分活动不能直接删除，只能终止或归档。已结束活动不能延时重新开放；已发布活动只允许归档或撤回展示。
- 活动时间必须完整处于所属周期内；修改周期会反向检查已有活动。团队调动不改写历史活动归属；额外历史查看权由管理员说明原因并单独授权。
- 邀请码锁定与评价进度独立；生成、同步或删除任务不会解除锁定。旧会话在撤销、锁定、密码或权限变化后失效。
- 批量操作逐项提交并持久化结果，支持幂等重试与中断恢复。活动、成员、邀请和任务列表默认分页 20 条，最大 200 条；每次创建/补充任务受 20,000 条上限约束。

## 评分与界面

支持成员评价及团队整体评价，二者独立；成员目标可来自指定团队、部门或自定义列表。活动可配置 1–12 个评分维度、整数范围、加减方向、权重和取整方式。默认三项等权平均；首条评分后规则冻结。提交携带规则签名，过期表单必须重新加载。

新建活动在汇总整数加权分子后统一舍入，前端预览与后端提交使用同一计算源码，避免加权半分边界的浮点误差。历史活动保留原计算版本、签名与已有分数；计算版本不同的活动会分开比较趋势。

前端保持 Vue 3、TypeScript、Element Plus 与原有深浅色风格，兼容窄屏。提交响应丢失时先核对任务，避免重复评分。不同评分口径的历史点不会被连接成可比趋势。

## 架构与边界

生产使用 Nginx、PM2 单进程 fork、原生 Node HTTP 路由与关系型 SQLite（WAL / FULL / 短事务）。没有全局请求队列；常规业务读写不使用整库快照。

| 路径 | 职责 |
| --- | --- |
| `src/` | 页面、权限提示、分页、一次性链接与复核组件 |
| `server/http/` | 路由、鉴权、请求校验与日志 |
| `server/domain/` | 生命周期、隐私策略、导入与评分规则 |
| `server/repositories/sqlite/` | SQL 读写、发布快照、邀请、批量及维护 |
| `server/security/` | 密码、HMAC 凭证、服务端会话、限流 |
| `server/storage/` | Schema 5、迁移、加密备份 |
| `scripts/database-maintenance.mjs` | 备份、验证、迁移与离线恢复 CLI |
| `edge-functions/api/[[default]].js` | 保留的旧兼容运行时，未扩展为 Node v1.6 功能 |

这是应用接口层的匿名保护。能够解密完整数据库备份、访问服务器或持有数据库及应用密钥的人仍可能关联资格、任务和评分；不要把它描述为对数据库管理员不可逆匿名。

## 备份与恢复

统计 JSON 是不可恢复的发布结果报告。网页业务备份使用口令加密，导入经过上传、校验、预览、确认及恢复前一致性备份；保留当前后台账号并撤销会话，恢复后重新登录。完整 SQLite 灾备由 CLI 处理，并且必须单独保管环境配置、邀请码密钥及备份口令。

网页加密备份原文上限 36 MiB，专用上传请求上限 50 MiB，普通 API 仍为 2 MiB；更大的备份使用离线 CLI（当前 512 MiB 安全上限）。自动维护按小时清理过期会话和日志，配置备份口令后每日加密备份、每周完整性检查。不会自动删除历史评分。

升级 Schema 4 必须先停写、完成可验证的加密备份，再执行显式迁移。旧版不能打开 Schema 5；恢复任何备份都会撤销尚未结束的限时链接，需要重新发放。详见 [部署、迁移和回退](./SERVER_DEPLOYMENT.md)。

## 本地开发

要求 Node.js **22.16 或更新的受支持版本**；生产建议使用 Node 22 LTS 的最新安全小版本。22.16.0 是兼容性测试下限。

```bash
npm ci
npm run dev:api
npm run dev
```

前端：`http://127.0.0.1:5173`；后台：`http://127.0.0.1:5173/admin/login`。

本地 API 使用与生产相同的原生后端，数据在 `data/development/`。仅本地演示账号为 `admin` / `Local-only-password-2026!`，首次登录须改密；可用 `INITIAL_ADMIN_PASSWORD` 覆盖。生产拒绝演示数据、占位密钥及非 Secure Cookie，并要求绝对持久化目录。

## 验证

```bash
npm ci
npm audit
npm run check:functions
npm run test:api
npm run test:server
npm run test:optimization
npm run test:hardening
npm run test:deployment
npm run test:r2:http-concurrency
npm run test:r2:repository-concurrency -- --iterations 100
npm run test:r2:queue-removal
npm run test:golden
npm run test:r2:domain-closeout
npm run check:snapshot-usage -- --expect-clean
npm run build
npm run docs:validate
npm run docs:build
npx playwright install chromium
npm run test:e2e
```

浏览器测试使用隔离的合成 SQLite 数据，覆盖桌面 Chromium 与移动设备模拟；不访问生产。测试不改写服务响应，也不替换过期 Cookie。文档构建工具已列入开发依赖及锁文件。

CI 分别在 Node 22.16.0 和当前 Node 22 上运行验证与浏览器测试；两个版本全部成功后才通过稳定的 `validate`、`browser` 汇总门禁。额外的合成灾备演练和容量基准可重复运行：

```bash
npm run test:recovery -- --profile medium --output /absolute/path/recovery.json
npm run test:performance -- --samples 40 --output /absolute/path/performance.json --enforce-targets
```

发布应使用完整通过当前提交检查的精确 SHA。仓库不自动部署，服务器操作由项目所有者执行。请阅读 [发布前验收](./docs/architecture/v1.6-release-readiness.md)、[变更说明](./CHANGELOG.md)、[修复验收表](./docs/architecture/v1.6-remediation-checklist.md)；旧 [EdgeOne 文档](./EDGEONE_DEPLOYMENT.md) 仅用于兼容参考。
