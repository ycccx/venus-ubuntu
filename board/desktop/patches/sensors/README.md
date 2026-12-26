# 传感器用户态栈（SLPI / Qualcomm SSC）— 2026-12-15

手机侧（rootfs 持久化，重建 rootfs 后需重做）：

1. **fastrpc 模块**：VM `/mnt/venusbuild-data/linux-7.2.6` 执行
   `make ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- -j8 M=drivers/misc modules`
   → `drivers/misc/fastrpc.ko`（源是 `drivers/misc/fastrpc.c`）。
   拷到手机 `/lib/modules/7.2.6-sm8350/kernel/drivers/misc/fastrpc.ko`，`depmod -a`。
   SLPI up 后自动加载，出现 `/dev/fastrpc-sdsp`（label `sdsp`）与 `/dev/fastrpc-adsp`。
2. **apt 依赖**（需代理，见 HANDOFF §4.13⑥）：
   `meson ninja-build pkg-config libqmi-glib-dev libqrtr-glib-dev libglib2.0-dev
   libgudev-1.0-dev libpolkit-gobject-1-dev libprotobuf-c-dev protobuf-c-compiler
   protobuf-compiler gobject-introspection libgirepository-1.0-dev
   libgirepository-2.0-dev python3-dev libudev-dev erofs-utils qrtr-tools`
3. **libssc 0.4.4**（https://codeberg.org/DylanVanAssche/libssc tag v0.4.4）：
   `meson setup build --prefix=/usr/local && ninja -C build && ninja -C build install && ldconfig`
4. **iio-sensor-proxy 3.9**（https://gitlab.freedesktop.org/hadess/iio-sensor-proxy tag 3.9，Ubuntu 3.8 无 SSC）：
   `meson setup build --prefix=/usr -Dssc-support=enabled -Dtests=false -Dgtk-tests=false
   -Dudevrulesdir=/usr/lib/udev/rules.d -Dsystemdsystemunitdir=/usr/lib/systemd/system`
   `&& ninja -C build && ninja -C build install`
5. **hexagonrpcd 0.5.0**（https://github.com/linux-msm/hexagonrpc tag v0.5.0）：
   打补丁 `hexagonrpcd-registry-files.patch`（`rpcd_builder.c`：虚拟 registry 目录加挂
   `sns_reg_version`、`sns_reg_config`；不加则 DSP 卡在写 `temp.json` 约 1 分钟并刷屏）
   `meson setup build --prefix=/usr && ninja -C build && ninja -C build install`
6. **文件根** `/root/qcom/sm8350/Xiaomi/venus`（0.5.0 扁平布局）：
   - `sensors/config/*.json` ← vendor 分区 `/etc/sensors/config`（super 内 `vendor_a` 为 EROFS：
     自写 `lp.py` 解析 LP metadata → `dmsetup create vendor_a` → `fsck.erofs --extract --path=/etc/sensors`）
   - `sensors/registry/registry`、`sns_reg_version`、`sns_reg_config` ← persist `/dev/sda21`
     `/sensors/registry/`（mount ro 会因 journal dirty 失败，用 `debugfs -R "dump ..."`）
   - `sensors/sns_reg.conf` ← vendor `/etc/sensors/sns_reg_config`
   - `socinfo/{hw_platform=VENUS,platform_subtype=Unknown,platform_subtype_id=0,platform_version=65536,soc_id,revision,family,machine}`
     （hw_platform 必须是 `VENUS`，json 配置的过滤器含它；其余 3 个内核未在 `/sys/devices/soc0` 暴露，手工补齐）
7. **服务/规则**：`hexagonrpcd.service` → `/etc/systemd/system/` + `systemctl enable`；
   `81-ssc-venus.rules` → `/etc/udev/rules.d/`（给 `fastrpc-sdsp` 加
   `ssc-accel ssc-light ssc-compass ssc-proximity`；上游 80 规则只给 light/compass；
   并加 `ENV{ACCEL_MOUNT_MATRIX}="-1, 0, 0; 0, -1, 0; 0, 0, 1"`（2026-12-16 由 `1,0,0;0,-1,0;0,0,1` 改来，
   修横屏上下颠倒；**用户 2026-12-16 已实测确认旋转方向正常**）。
   iio-sensor-proxy.service 为 static，由 udev `SYSTEMD_WANTS` 拉起。
8. **iio-sensor-proxy 补丁** `iio-sensor-proxy-ssc-fixes.patch`（已应用到 `/root/src/iio-sensor-proxy-3.9` 并重装）：
   - `handle_generic_method_call` Claim 分支：把新 client 插入 `data->clients[]` 后立即
     `send_dbus_event_for_client(data, sender, mask_for_sensor_type(type))`（否则 mutter/gsd 缓存
     `HasAccelerometer=false`，永不 Claim，`PanelOrientationManaged=false`）；
   - `name_acquired_handler`：发现/打开传感器后，对已有 client 的 sensor 设
     `sensor_startup_dbus_event_delayed=TRUE` 并 `driver_set_polling(TRUE)`。
8b. **方向防抖 + 光心跳** `iio-sensor-proxy-orientation-heartbeat.patch`（叠加在 8 之上，已应用到
   `/root/src/iio-sensor-proxy-3.9` 并重装，备份 `/usr/libexec/iio-sensor-proxy.bak-232950`）：
   - `ORIENTATION_SETTLE_US=150ms`：候选方向（`pending_orientation/pending_orientation_since`）持续
     ≥150 ms 才更新 `previous_orientation` 并 `send_dbus_event(PROP_ACCELEROMETER_ORIENTATION)`；
     回到原方向则取消候选（防抖）。
   - 光传感器心跳 `LIGHT_HEARTBEAT_MS=250`：`light_changed_func` 首次上报后启动定时器，只要有 light
     client 且 `previous_level>0` 每 250 ms `send_dbus_event(PROP_LIGHT_LEVEL)`。TMD3719 是 on-change
     传感器（sample-rate 0），没有心跳时 gsd-power 的低通滤波器只在光照变化时才收到数据 → 自动亮度
     不平滑/不持续；加心跳后实测 gsd-power 每 250 ms 连续输出 `Calculated new target brightness`。
8c. **未 Claim 客户端广播** `iio-sensor-proxy-broadcast-unclaimed.patch`（叠加在 8/8b 之上，已应用到
   `/root/src/iio-sensor-proxy-3.9`、`ninja -C build install`，备份 `/root/iio-sensor-proxy.pre-broadcast.bak`）：
   - `send_dbus_event_for_client` 允许 `destination_bus_name == NULL`（`g_dbus_connection_emit_signal`
     广播），`name_acquired_handler` 发现传感器后调用
     `send_dbus_event_for_client(data, NULL, PROP_ALL)`。修复名先到、传感器后发现时 Mutter 的
     `GDBusProxy` 缓存 `HasAccelerometer=false` 且未 Claim、收不到后续 `PropertiesChanged` 的死锁；
     实测使 `org.gnome.Mutter.DisplayConfig.PanelOrientationManaged=true`（与 `ydotool --mouse-off` 配合）。
8d. **orientation 首读立即提交**（2026-12-17 晚补丁，已应用到手机 `/root/src/iio-sensor-proxy-3.9`
   并重装 `/usr/libexec/iio-sensor-proxy`）：8b 的 150 ms 去抖在 SSC on-change 传感器静止只报一次时
   会让 `AccelerometerOrientation` 永远停在 `undefined`；现当 `previous_orientation == ORIENTATION_UNDEFINED`
   时首个有效方向立即提交，之后的方向变化仍保留 150 ms 稳定窗口。累计改动完整 diff 保存为
   `iio-sensor-proxy-venus-current.patch`（相对上游 `iio-sensor-proxy.c.orig`，含 8/8b/8c/8d）。
9. **冷启动等待** `venus-wait-sensors` → `/usr/local/sbin/`（755），drop-in
   `iio-sensor-proxy-wait.conf` → `/etc/systemd/system/iio-sensor-proxy.service.d/venus-wait.conf`
   （`After=hexagonrpcd.service`、`ExecStartPre=/usr/local/sbin/venus-wait-sensors`、`TimeoutStartSec=200`）。
   脚本轮询 `ssccli --sensor accelerometer` 和 `light` 直到都出测量（最多 150 s，总返回 0）；
   避免 iio-sensor-proxy 在 DSP 就绪前 discover 失败且不重试（udev add 每事件只加一个 driver）。
   2026-12-17 晚已把墙钟 `date +%s` 改为 `/proc/uptime` 单调秒（避免开机 NTP 时间跳变令等待提前结束）；
   但冷启动 hexagonrpcd 对 DSP 写 `temp.json` 返回 `AEE_EUNSUPPORTED` 导致约 57 s 重试，传感器仍需
   约 66 s 才就绪，正根因待后续给 hexagonrpc 补写支持。
9b. **亮度回读竞态（Shell 侧）**：`board/desktop/extensions/venus-brightness-fix@venus.local/`
   → `/home/venus/.local/share/gnome-shell/extensions/` + `gsettings set org.gnome.shell enabled-extensions
   "['venus-brightness-fix@venus.local']"`（venus 所有）。mutter 50 用 logind `SetBrightness` 异步写 +
   udev 异步回读，晚到的旧值会被 Shell `syncWithBacklight()` 当成系统改亮度并放大写回 → 拖动亮度条满亮
   闪烁。扩展记录最近 2 s 写入值，回读命中则忽略。**Shell 只在启动时扫描扩展，需冷启动生效**（可查
   `gdbus call --session --dest org.gnome.Shell.Extensions --object-path /org/gnome/Shell/Extensions
   --method org.gnome.Shell.Extensions.ListExtensions` 是否出现该 uuid）。

验证（2026-12-15 冷启动实测）：
- `ssccli --sensor accelerometer`（平放 Z≈9.83）；`ssccli --sensor light`（~245 Lux）
- 冷启动约 68 s 后 iio-sensor-proxy 启动，`net.hadess.SensorProxy`：
  `HasAccelerometer=true`、`HasAmbientLight=true`、`AccelerometerTilt=face-up`、`LightLevel=245`；
  mutter `PanelOrientationManaged=true`（mutter 自动 Claim 加速度计）。
- 自动亮度：gsd-power 已 ClaimLight，背光随光照变化（实测 62 lux→1607、245 lux→1565/2047）。
- 转屏方向：用户 2026-12-16 实测确认正常（normal y≈-9.81、bottom-up y≈+9.81、left-up x≈+9.81、
  right-up x≈-9.81 的约定与 `ACCEL_MOUNT_MATRIX` 一致；如以后异常再改 udev `ACCEL_MOUNT_MATRIX`）。
- 已知噪声：SLPI handover IRQ 重复触发导致 `qcom_q6v5_pas ... Handover signaled, but it already happened`
  每 ~120 ms 一条；控制台已用 `/etc/sysctl.d/99-quiet-console.conf` + tmpfiles `ignore_loglevel=N` 静默
  （dmesg 仍有，下次内核可改 ratelimited）。
- `/vendor/dsp` 的 `sns_*.so` 动态库未拷（指南针/rotv 可能缺库）。

10. **libssc SINGLE_OUTPUT 支持与属性类型修复（2026-12-17 晚）** `libssc-sensor-venus.patch`：
   - libssc 0.3.0 的 `sensor_open()` 只处理 `continuous(0)` 与 `on-change(1)`，对 `single-output(2)`
     （`motion_detect`、`sig_motion`、`distance_bound`）触发 `g_assert_not_reached()` 直接崩溃。
     已在 `libssc-common-private.h` 增加 `SSC_STREAM_TYPE_SINGLE_OUTPUT 2`，并让 `sensor_open()`
     对其发送 514 (`SSC_MSG_REQUEST_ENABLE_REPORT_ON_CHANGE`)；实测 `motion_detect` 打开成功并收到
     `msg=771`，`sig_motion` 不再 abort。
   - 同时修正 `SSC_SENSOR_STREAM_TYPE`/`AVAILABLE`/`SAMPLE_RATE` 三个 GObject 属性类型
     （原 string↔uint/boolean/float 不一致），使 `available`、`stream-type`、`sample-rate` 可正确读取。
   - 新库已安装到 `/usr/local/lib/aarch64-linux-gnu/libssc.so.2`，`iio-sensor-proxy` 已重启正常；
     备份 `/root/libssc.so.2.pre-single.bak`、`/root/libssc-sensor.c.orig`。
   - 新增 `/usr/local/bin/ssc-raw-probe`（源码 `ssc-raw-probe.c`），可直接测任意 SSC data_type：
     `ssc-raw-probe pressure` 实测 ~1016.7 hPa（Bosch BMP285）；`gravity`、`rotv`、`game_rv`、
     `geomag_rv`、`hand_detect`、`screen_down` 均已实测有数据。
   - **完整盘点与待办见 `xiaomi11-sensor-matrix.md`**，原始 SUID 扫描输出见 `ssc-scan-20261217.txt`。
     关键结论：SSC 暴露 25 个 data_type；proximity 无 SUID（`only_default_values=false` 仍为 0）、
     hall 无 SUID；GPS 需先启用/移植 MPSS remoteproc 与装 modem 固件，目前无 `/dev/gnss` 支持。
   - 内存频率：用构建树补编译 `qcom_stats.ko`（`/root/qcom_stats.ko`）读
     `/sys/kernel/debug/qcom_stats/ddr_stats`，开机 1555/1708MHz 过渡后自动稳定在 3196MHz（最高档），
     未发现低频卡死；`qcom_aoss/ddr_frequency_mhz` 是只写固定频率调试接口（`echo 0` 恢复自动），
     实验后已重启恢复干净自动状态。
