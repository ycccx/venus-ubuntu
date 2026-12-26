# tools —— 刷机/体检用的小工具

## venus_flash.py

一个比手敲 `fastboot` 稳一点的刷写工具，作者在真机上用了几十次（v17 → v43 的 boot 更新都是它做的）。
它只有三条命令：

| 命令 | 写什么 |
|---|---|
| `check` | 只读：设备身份、槽位状态、分区表（有基线文件时才逐项比对） |
| `plan` / `install` | `boot_b` ← boot 镜像，`userdata` ← rootfs 镜像；**只写这两个分区** |
| `switch linux|android` | `fastboot set_active b` / `a` |

安全设计：默认 dry-run；真写要 `--execute` + 手打确认词（只写 boot_b 是 `OVERWRITE-BOOT-B`，
动了 userdata 是 `REPLACE-ANDROID-DATA`）；写之前核对镜像与构建记录里的 sha256；
`--only boot_b` 可以只换非活跃槽的引导镜像，Android 和 userdata 都不动。

```bash
export FASTBOOT=/path/to/fastboot          # 或直接放进 PATH
export VENUS_IMAGES=./build               # 放 venus-persist-boot-<tag>.img 和记录文件的目录
python3 venus_flash.py check
python3 venus_flash.py install --only boot_b --execute --confirm OVERWRITE-BOOT-B
python3 venus_flash.py switch linux --execute
```

### 与作者原版的差别

只做了发布需要的去个人化，逻辑没改：

- 删掉写死的设备序列号，改为可选的 `VENUS_SERIAL`（不设就要求“当前只有一台 fastboot 设备”）；
- `fastboot` 路径、镜像目录、基线文件都改成环境变量/参数，默认在当前目录下找；
- 分区基线文件变成可选，缺了只跳过比对，不阻止 `check`；
- 去掉作者那台机器的构建 tag 默认值（改成 `v1`，按自己的命名传 `--tag` / `--boot-tag`）。

### 没验证过的部分

`switch android` 走的是 `set_active a`，与 `switch linux` 对称，但设备坏之前只实际用过
`switch linux`。刷回 Android 前建议先 `fastboot getvar current-slot` 确认当前槽。