# mutter 补丁：RDP 远程屏创建时不再让 gnome-shell 段错误（2026-12-20）

> 2026-12-20 02:50 在手机上从 Ubuntu 源码包重新编译、安装并重启验证。运行库 sha256 前缀 `888fbd867559cb41`。
> 本目录同时含上一版「触摸模式」补丁，两者一起打在同一个源码树里。

## 1. 问题与根因（实测）

- 现象：手机横屏时从 PC 用 RDP 连入，`Added virtual monitor Meta-0` 后约 100 ms gnome-shell 段错误（signal 11），整个桌面会话退出，手机停在登录界面。竖屏连入不崩。
- 根因（核心转储 + 50.1 源码逐行核对，见 `RDP-RESUME-20261219-2220.md`）：mutter 套用「加入虚拟屏之前那份显示器配置」时，把虚拟屏的 CRTC 配置留成空指针；随后 PipeWire 重新协商格式，`ensure_virtual_monitor()` 已存在分支直接取 `meta_virtual_monitor_get_crtc_mode()` → 解引用空指针。横屏时套用的是「当前配置」（不含虚拟屏），竖屏时套用的是「线性配置」（含虚拟屏），所以只有横屏崩。上游 main 未修。
- 为什么横屏时「当前配置」会被认为完整——**未解释**；补丁不依赖这个答案，而是让状态自愈。

## 2. 补丁内容（`mutter-rdp-virtual-monitor-v1.patch`）

| 位置 | 改动 |
|---|---|
| `src/backends/meta-virtual-monitor.c` `meta_virtual_monitor_get_crtc_mode()` | CRTC 配置为空时返回 NULL（不再解引用） |
| `src/backends/meta-screen-cast-virtual-stream-src.c` `get_specs()` | 没有模式时放弃本次协商（返回 FALSE） |
| 同文件新增 `ensure_virtual_monitor_is_configured()` | 虚拟屏没有模式时，套用一份线性配置（含虚拟屏），并写一条主题日志 `Virtual monitor was left out of the applied monitor configuration, applied a linear one` |
| 同文件 `ensure_virtual_monitor()` | 「已存在」分支先调用上面的自愈；没有模式就不再往下走 |
| 同文件创建路径、`initable_init()` | `meta_monitor_manager_reload()` 之后调用自愈 |

与 `../mutter-touchmode/mutter-touchmode-native-v1.patch`（`update_touch_mode()` 强制触摸模式，已验收的自动旋转依赖它）一起应用；touchmode 那一处有 1 行偏移模糊（fuzz 1），结果正确。

## 3. 产物与手机上的位置

| 项目 | 位置 |
|---|---|
| 补丁源文件 | 本目录 `mutter-rdp-virtual-monitor-v1.patch`、`../mutter-touchmode/mutter-touchmode-native-v1.patch` |
| 编好的包 | 本目录 `libmutter-18-0_50.1-0ubuntu2.6_arm64.deb`（1,466,848 字节；手机 `/root/mutter-build/` 同一份，另存 `/root/mutter-native-backup/libmutter-18-0-venus-touchmode-rdp_50.1-0ubuntu2.6_arm64.deb`） |
| 运行库 | `/usr/lib/aarch64-linux-gnu/libmutter-18.so.0.0.0`，sha256 前缀 `888fbd867559cb41`，2,832,288 字节，导出符号 996 个（与上一版完全相同） |
| 源码树与构建日志 | 手机 `/root/mutter-build/`（`mutter-50.1/`、`build.log`、`x/`、`new.syms`/`old.syms`） |
| 构建脚本 | `../../tools-20261220/mb_*.sh`（见 §4） |

## 4. 重编步骤（在手机上，root；约 6–7 分钟编译 + 打包）

1. `mb_step1.sh`：临时加 deb-src 源（tuna 镜像，`resolute` 系列）→ `apt-get update` → 只**模拟** build-dep，看会新装/升级什么。
2. `mb_step2.sh`：`apt-get source mutter=50.1-0ubuntu2.6`，核对版本与要改的三处代码。
3. 把两个补丁拷到 `debian/patches/` 并追加到 `debian/patches/series`（`mb_build.sh` 的前半段）。
4. **手工打补丁并登记 quilt 状态**（`mb_apply.sh`）：这台机器的 dpkg 是 1.23.7，`dpkg-source --before-build` **不会**推入 quilt 补丁，debhelper 这里也不跑 quilt（未安装）。所以要把每个补丁备份目录建到源码树根的 `.pc/<补丁名>/`、`patch -p1` 应用、把补丁名追加到 `.pc/applied-patches`，然后核对：新函数出现 3 次（定义 + 2 处调用）、`if (!crtc_config)` 1 次、`Venus (Xiaomi 11)` 注释存在。核对不过不要开编。
5. `DEB_BUILD_OPTIONS="nocheck parallel=8" dpkg-buildpackage -b -uc -us`（后台，日志 `build.log`）。
6. `mb_install.sh`（不带参数 = 只检查）：解包比对运行库、看两条补丁日志串是否都在、导出符号差异；`mb_install.sh install` = 停 gdm → `dpkg -i` → 重启。
7. 重启后**第一件事** `mb_post.sh`：`apt-mark hold libmutter-18-0`（`dpkg -i` 会把 hold 清掉），再核对库哈希、Shell 映射的是新库。

## 5. 验证结果（2026-12-20 02:55 重启后）

- 横屏连入（p1）：不崩，远程屏 1600×900 独占，断开后面板回到竖屏 scale 2。
- 竖屏连入正常断开（p2）、异常断开（p3）：均正常还原。
- 熄屏状态下连入（g3/g4，另见闸门修复）：正常。
- 桌面 Shell 报错 0；基线自检 ALL PASS（哈希已更新为 `888fbd867559cb41`）。
- `Added virtual monitor` 时会多一条 mutter 警告 `maybe_update_cursor_plane: assertion 'crtc_state_impl' failed`（优先级 4 = warning，非致命）。**这条警告在打补丁之前的启动里也有**（boot -3、boot -5 各 1 条），不是本补丁引入的；出现频率看似高了一些（本次启动 3 条 / 6 次虚拟屏增删），未观察到任何功能影响。

## 6. 回滚

```bash
systemctl stop gdm
dpkg -i /root/mutter-native-backup/libmutter-18-0-patched-touchmode_50.1-0ubuntu2.6_arm64.deb   # 上一版（仅触摸模式，sha 0c1a3094d97ab054）
apt-mark hold libmutter-18-0
systemctl reboot
```

## 7. 坑

- `tail -n 6` 看 `dpkg-source` 的输出会漏掉「补丁没应用」的迹象；要直接 grep 源码里的标记。`.pc` 在源码树**根目录**，不在 `debian/patches/` 下。
- `touch_mode = TRUE` 这个字符串上游代码里本来就有一行，不能用它判断补丁是否生效；要用补丁里独有的注释或 `objdump` 看 `update_touch_mode`。
- `dpkg -i` 会清掉 apt hold。
- 临时 deb-src 源 `/etc/apt/sources.list.d/venus-ubuntu-src.sources` 已删除。
