# dsh-model-fallback-mini

> 主模型额度耗尽、被限流、鉴权失败或服务不可用时，**在同一轮内**切到备用模型继续，
> 而不是让这一轮直接失败。零运行时依赖，只挂 `llm` 与 `webServer` 两个宿主服务。

[English](README.en.md)

## 它解决什么

一次对话常常死在主模型上：额度用完、429 限流、token 失效、上游 5xx。
默认行为是这一轮直接报错，用户要自己换个模型再问一遍。
本插件在 `agent/request-finish` 瀑布里识别这类**硬伤**（DSH 0.4.0 起；官方 `llm-retry`
先按错误码退避重试，重试耗尽或码不可重试时才切备用），改道到备用路由，并把改道事实先播报一句，
让对话里的上下文是连贯的。

## 工作方式

```
模型请求 → 失败
   ↓ 判定「是不是硬伤」
不是硬伤 ──────────────→ 原样抛出（不干预）
   ↓ 是硬伤
预检：备用路由可用吗？
   ├─ 不可用 → 原样抛出（不拿更差的模型顶）
   └─ 可用
        ↓
播报「主模型 X 失败（QUOTA: …），正在切 Y」（pre-step 插入会话上下文）
        ↓
用备用路由重发本轮请求
        ↓
成功 → 本轮正常结束，用户几乎无感
失败 → 记下失败，尝试下一条备用路由（最多 3 条，按配置顺序）
全部失败 → 抛出最后一个错误
```

- **跳循环**（每条目标路由一跳）套**跳内 attempt 循环**（每跳至多 1 次修复尝试）。
- **重入守护**：本插件自己发出的备用/修复调用带一个内部标记，遇到它直接放行 ⇒
  不会因为兜底请求再失败而无限递归。
- **失败只认硬伤**：默认硬伤集是额度、鉴权、凭据缺失、模型未知、限流、服务端错误等
  （见下表）。内容拒答、上下文超窗、参数不支持等**不是**硬伤 ⇒ 不会被兜底掩盖。

## 配置

插件行 `model-fallback-mini` 的配置（也可在设置页「模型兜底」面板里改）：

| 键 | 类型 | 说明 |
|---|---|---|
| `fallbacks` | `{provider, model}[]` | 1~3 条备用路由，按顺序尝试。**默认为空 = 不启用** |
| `heads` | `{provider, model}[]` | 可选：限定「哪些主模型」才允许兜底；留空 = 任意主模型都可兜底 |
| `codes` | `string[]` | 可选：整体替换默认硬伤错误码集合。显式给出时必须非空 |
| `quotaText` | `string[]` | 可选：额外的额度关键词（正则字符串），文本证据优先于错误码 |

### 默认硬伤错误码

```
QUOTA  ACCOUNT_QUOTA  ACCOUNT_SIGN_IN_REQUIRED  ACCOUNT_TOKEN_INVALID
AUTH  INVALID_CREDENTIAL  MISSING_CREDENTIAL  NO_CREDENTIAL_STORE
NO_ADAPTER  UNKNOWN_MODEL  MODEL_UNSUPPORTED  RATE_LIMIT  SERVER
```

### 额度词表（文本证据优先于错误码）

插件额外识别这些文本（部分上游会用自然语言而不是错误码表达额度问题）：

```
weekly usage limit
reached … usage limit
usage limit (reached|exceeded|exhausted)
quota (exceeded|exhausted|reached)
insufficient (quota|balance|credits)
out of (credits|budget)
余额不足 / 额度(用完|耗尽|不足)
```

## 设置页

客户端半边在**设置 → 插件 → 模型兜底**提供面板：增删备用路由（provider / model 可从本机
已配置的模型目录里选）、限定主模型范围、查看当前是否启用。数据走宿主 HTTP：

| 路由 | 方法 | 用途 |
|---|---|---|
| `/api/model-fallback-mini/config` | GET/PUT | 读 / 写插件配置 |
| `/api/model-fallback-mini/models` | GET | 列出本机可用的 provider / model，供选择 |

## 安装

### 方式一：从 GitHub 仓库安装（推荐）

```js
plugin_manager({
  action: "install_bundle",
  target: "git+https://github.com/zzl0244/dsh-model-fallback-mini.git",
})
```

或者：

```bash
dsh plugin --profile web add git+https://github.com/zzl0244/dsh-model-fallback-mini.git
```

### 方式二：本地目录安装（开发用）

```js
plugin_manager({ action: "install_bundle", target: "/absolute/path/to/dsh-model-fallback-mini" })
```

插件只往自己的 `cordis.patch.yml` 里插一行，**不改** profile 的 `cordis.patch.yml`。
宿主侧改动需重启 DSH；客户端改动走 HMR。


### 局域网直连（NAS 包仓库，不需要外网）

同一局域网内可以直接从 NAS 上的只读包仓库拉预编译包（**不碰 GitHub、不碰 npm**）：

```bash
dsh plugin --profile web add http://192.168.2.108:8901/dsh-model-fallback-mini-0.1.0.tgz
```

## 注意与限制

- **备用路由的计费按主模型定价**：被兜底的那一轮，usage 仍按主模型的价格记账。
  建议把备用配成本地或免费模型。
- **备用模型的能力可能弱于主模型**（上下文窗口、思考档位、视觉输入）。插件不会替你
  校验能力差异，切过去后由该模型自己的限制决定结果。
- **凭据是分开的**：备用路由必须自己在 DSH 里配好凭据，否则这一跳会因
  `MISSING_CREDENTIAL` 失败，插件会继续试下一条。
- 插件只处理**模型请求**的失败，不处理工具调用失败、也不重试已经成功的请求。

## 测试

```bash
node --test test/*.test.mjs
```

## DSH 0.4.0 兼容（2026-12-27）

- `agent/request-error` 在 DSH 0.4.0-rc.1 已移除，监听器迁到 `agent/request-finish`；该事件每次尝试结束都会触发（成功也触发），所以先判 `reason.kind === 'error' || 'aborted'`，失败信息取 `reason.failure`，provider 取 `config.provider`。
- `engines.dsh`：`>=0.4.0-rc.1 <0.5.0-0`；版本 `0.2.2 → 0.2.3`。
- 验证：`node --test test/*.test.mjs` **41/41**（新增「成功尝试放行」用例）。

## 许可

[MIT](LICENSE)
