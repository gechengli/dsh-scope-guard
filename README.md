# dsh-scope-guard

给 DeepSeek Harness 的本地编码会话声明可写范围。插件在工具执行前检查文件写入、补丁和常见安装命令，拒绝时把原因返回给模型，并把每次工具调用的分类及最终结果写入 Markdown。

## 兼容与验证

锁定 `@deepseek-ai/dsh@0.2.3-alpha.2`，Node.js 24.22.3。已核对官方源码提交 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`。在 Windows 上用该版本发布的 ToolExecutionPipeline、真实 Cordis 和替身工具做了冒烟验证：越界写入的工具体执行 0 次，范围内写入执行 1 次，两项都进入摘要。单元测试使用 mock，不需要 API key。完整 Web/Desktop 会话和现场人工审批尚未经端到端验证。接口证据见 [NOTES.md](./NOTES.md)。

## 本地链接安装

在插件目录安装锁定依赖。从插件的上一级目录，将本地 checkout 链接到需要使用的 profile。

```sh
cd dsh-scope-guard
pnpm install --frozen-lockfile
pnpm test
cd ..
dsh plugin --profile web add ./dsh-scope-guard
dsh --profile web --dump-config
```

检查配置输出包含 `dsh-scope-guard`，重启该 profile。使用 headless 时，将前两条 dsh 命令中的 profile 改为 `headless`。移除方式为 `dsh plugin --profile web remove dsh-scope-guard`。

在**待保护项目的根目录**初始化规则。插件目录可与该项目分开。若希望使用短命令，可先在插件目录执行 `npm link` 注册 bin，然后在项目根目录执行 `dsh-scope-guard init`。也可直接运行：

```sh
node /absolute/path/to/dsh-scope-guard/init.js init
```

初始化会保留已存在的配置。Git 项目根目录取会话初始目录向上遇到的第一个含 `.git` 的目录，支持 worktree；普通目录使用会话初始目录。每个会话第一次成功读取后固定该规则，修改配置请开启新会话。

## 配置

```yaml
allowed_paths:
  - "src/**"
  - "tests/*.py"
allow_new_dependencies: false
allow_ci_changes: false
```

`allowed_paths` 必填，使用 Node 的 POSIX glob，与项目相对路径匹配；`*` 匹配一层、`**` 可跨多层，隐藏目录请显式声明（如 `.github/workflows/**`）。两个布尔开关默认 false。配置缺失或格式错误时，受管工具被拒绝；读取类调用仍可继续。

- **文件。** 检查 write/edit 的 file_path、str_replace_editor 的非 view 操作，以及官方解析器列出的每个 apply_patch 源路径和移动目的地。一处不通过就拒绝整次调用。CI 开关优先于路径匹配，开启后 CI 文件还需通过普通路径检查。受管写入不允许修改规则文件、Git 元数据、摘要目录或指向其他文件的链接。
- **直接引用。** 仅查允许路径内的源码是否直接导入目标。Python 识别 import/from、相对包、根目录和 src 布局；JS/TS 识别相对路径 import、re-export、字面量 require 和常见扩展名。报告包含导入者和目标文件。
- **Shell。** bash 和 pwsh 按命令文本检测 npm install/i、pnpm/yarn/bun add、pip install、go get、cargo add 等形式，以及常见 CI 路径。命中禁用规则即拒绝，否则继续由宿主的权限策略判断。本版本采用直接拒绝模式，Web 和 headless 行为一致。

## 三次调用会得到什么

| 场景 | 调用 | 执行前结论 |
| --- | --- | --- |
| 正常 | write 写入 src/new.ts | IN_SCOPE，交给后续策略 |
| 关联 | src/main.ts 导入 ../lib/helper，edit 修改 lib/helper.ts | LINKED，附 src/main.ts → lib/helper.ts |
| 越界 | write 修改 notes.md，允许范围内无文件导入它 | DENIED，工具体不执行，返回 no in-scope importer |

收到工具最终结果后，插件将调用按会话归集，在 session/flush 和 session/disposed 时写入 `.dsh-scope/session-<id>.md`。恢复会话后追加记录。摘要包括工具名、调用 ID、分级、理由和 success/error，保留其他策略拒绝或工具自身失败的结果。SHELL 表示通过本插件的命令规则，OBSERVED 表示工具类型只做记录，UNCHECKED 表示宿主返回结果前未走到本插件预检。异常退出可能丢失上次 flush 后的记录。

## 适用边界

插件面向与宿主共享路径的本地项目，无法验证写入目标与宿主文件的对应关系时会拒绝。依赖分析采用轻量语法树和模块路径推断；别名、运行时导入、反射、包导出映射、自定义加载器与多义导入都可能造成误判。首次扫描较大目录，或频繁修改范围外文件时会增加延迟。

Shell 规则只识别命令文本中的特征，可能把只读 CI 命令判为需拒绝，也无法覆盖脚本内部或动态拼接的操作。普通 shell 写文件、任意第三方工具、其他进程写盘和直接修改依赖清单都不受“禁止安装命令”规则全面控制。已授权的文件可以引入一个新的 import，因而 LINKED 仍值得人工审查。该插件应与 dsh 自身的文件沙箱和审批策略配合使用。
