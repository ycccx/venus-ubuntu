// SPDX-License-Identifier: GPL-2.0
/*
 * STMicroelectronics FTS 触摸屏驱动（小米 11 / venus，3-wire SPI）
 *
 * 协议与时序全部照抄厂商实现
 * （Evolution-X-Devices/kernel_xiaomi_venus, drivers/input/touchscreen/fts_spi）：
 *
 *  - 上电（fts_chip_powercycle）：复位保持有效 → vdd → 1ms → avdd → 5ms → 10ms → 释放复位
 *  - 复位脉冲（fts_system_reset 的 GPIO 分支）：拉低 10ms → 拉高
 *  - 读 FIFO 事件（pollForEvent）：命令 0x87 + 读 8 字节，SPI 下第 0 字节是 dummy
 *  - 事件首字节 0x03 = EVT_ID_CONTROLLER_READY
 *  - 读系统信息：writeSysCmd(0xA4,0x06,{0x01}) 后读 framebuffer 208 字节（命令 0xA7）
 *  - 开扫描：{0xA0, mode, settings}
 *  - 触点事件：0x13 enter / 0x23 motion / 0x33 leave
 *      id  = (e[1] & 0xF0) >> 4, 类型 = e[1] & 0x0F
 *      x   = ((e[3] & 0x0F) << 8) | e[2]
 *      y   = (e[4] << 4) | ((e[3] & 0xF0) >> 4)
 *
 * 2026-12-19（自适应轮询）：事件仍然靠轮询读取（见 probe 里的说明），但间隔随模式变：
 * 亮屏（active 扫描）保持 20 ms；灭屏手势模式降到 FTS_POLL_GESTURE_MS。灭屏时主机只需要
 * 取回芯片自己判定的双击事件，晚 80 ms 取没有功能影响，却把空闲时约 93 次/秒的 SPI 中断
 * （a8c000.spi，每次轮询约 1.9 次）降到约 1/4，SPI 控制器也不再被持续占用。回到 active
 * 扫描时立即触发一次轮询并恢复 20 ms，首触延迟不变。
 */

#include <linux/delay.h>
#include <linux/gpio/consumer.h>
#include <linux/input.h>
#include <linux/input/mt.h>
#include <linux/interrupt.h>
#include <linux/mod_devicetable.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/regulator/consumer.h>
#include <linux/sysfs.h>
#include <linux/spi/spi.h>
#include <linux/workqueue.h>

/* 厂商协议常量 */
#define FTS_CMD_FIFO_READONE	0x87
#define FTS_CMD_FRAMEBUFFER_R	0xA7
#define FTS_CMD_SYSTEM		0xA4
#define FTS_CMD_SCAN_MODE	0xA0

#define FTS_SYS_CMD_LOAD_DATA	0x06
#define FTS_LOAD_SYS_INFO	0x01
#define FTS_SCAN_MODE_ACTIVE	0x00

#define FTS_EVENT_SIZE		8
#define FTS_MAX_EVENTS		32
#define FTS_FIFO_READALL	0x87	/* SPI 下 READALL/READONE 同码：一次取回 FIFO 里所有事件 */
#define FTS_EVT_NOEVENT		0x00
#define FTS_EVT_CONTROLLER_READY	0x03
#define FTS_EVT_ENTER_POINT	0x13
#define FTS_EVT_MOTION_POINT	0x23
#define FTS_EVT_LEAVE_POINT	0x33
#define FTS_EVT_STATUS_UPDATE	0x43
#define FTS_EVT_USER_REPORT	0x53
#define FTS_EVT_DEBUG		0xE3
#define FTS_EVT_ERROR		0xF3

#define FTS_TOUCH_TYPE_FINGER	0x01
#define FTS_TOUCH_TYPE_GLOVE	0x02
#define FTS_TOUCH_TYPE_HOVER	0x03

#define FTS_SYSINFO_SIZE	208
#define FTS_MAX_FINGERS		10
#define FTS_CS_DELAY_US		10

/* 轮询间隔：亮屏 20 ms（首触延迟上限）；灭屏手势模式只取双击事件，可以慢得多 */
#define FTS_POLL_ACTIVE_MS	20
#define FTS_POLL_GESTURE_MS	160

struct venus_fts {
	struct spi_device *spi;
	struct device *dev;
	struct input_dev *input;
	struct gpio_desc *reset_gpio;
	struct regulator_bulk_data *supplies;
	int num_supplies;
	int irq;
	struct mutex lock;	/* 保护 SPI 事务与事件读取 */
	u16 x_max;
	u16 y_max;
	bool ready;
	bool suspended;		/* 系统挂起中：暂停轮询，resume 后恢复 */
	bool powered;		/* 触摸供电是否已打开（避免 unbalanced disable 警告） */
	bool gesture_mode;	/* 双击唤醒：芯片处于 LP gesture scan */
	struct delayed_work poll_work;	/* 调试用轮询：绕开中断直接读事件 */
	unsigned int poll_ms;
	int log_budget;
};

/* ---------- 底层 SPI 事务 ---------- */

/*
 * 厂商 fts_write_read：命令与数据必须在同一个 CS 内（同一个 spi_message 的两段 transfer），
 * 中间抬起 CS 芯片会丢弃整次事务。读到的第 0 字节是 dummy，需要丢掉。
 */
static int venus_fts_xfer(struct venus_fts *ts, const u8 *tx, int tx_len,
			  u8 *rx, int rx_len)
{
	struct spi_transfer xfer[2] = { { 0 }, { 0 } };
	struct spi_message msg;
	int ret;

	spi_message_init(&msg);

	xfer[0].tx_buf = tx;
	xfer[0].len = tx_len;
	xfer[0].delay.value = FTS_CS_DELAY_US;
	xfer[0].delay.unit = SPI_DELAY_UNIT_USECS;
	spi_message_add_tail(&xfer[0], &msg);

	if (rx && rx_len) {
		xfer[1].rx_buf = rx;
		xfer[1].len = rx_len + 1;	/* dummy + 数据 */
		xfer[1].delay.value = FTS_CS_DELAY_US;
		xfer[1].delay.unit = SPI_DELAY_UNIT_USECS;
		spi_message_add_tail(&xfer[1], &msg);
	}

	ret = spi_sync(ts->spi, &msg);
	if (ret)
		return ret;

	if (rx && rx_len)
		memmove(rx, rx + 1, rx_len);

	return 0;
}

static int venus_fts_write(struct venus_fts *ts, const u8 *tx, int len)
{
	return venus_fts_xfer(ts, tx, len, NULL, 0);
}

static int venus_fts_read_event(struct venus_fts *ts, u8 *ev)
{
	u8 cmd = FTS_CMD_FIFO_READONE;

	return venus_fts_xfer(ts, &cmd, 1, ev, FTS_EVENT_SIZE);
}

/*
 * 逐事件读 FIFO（本项目 2026-12-14 的实测改动，相对参考副本）。
 * 参考副本一次读 FTS_EVENT_SIZE * FTS_MAX_EVENTS = 8 * 32 = 256 字节（venus_fts_xfer 再加 1 个
 * dummy 字节 = 257）。geni SPI 的 geni_can_dma() 用 len > tx_fifo_depth * fifo_width / bits_per_word
 * 决定走 FIFO 还是 DMA，这台机器上这个值是 256：209 字节的 sysinfo 读走 FIFO 成功，257 字节就越界
 * 走 DMA 并失败，boot v6b 实测每次返回 -22（"venus-fts: 读事件失败 -22"）。厂商协议本来就是一次读
 * 8 字节一个事件（pollForEvent：命令 0x87 + 读 8 字节），所以这里改成逐事件读，读到 NOEVENT 或
 * 到 FTS_MAX_EVENTS 为止；每次事务 9 字节，仍在 FIFO 路径内。
 */
static int venus_fts_read_all(struct venus_fts *ts, u8 *events, int *count)
{
	u8 cmd = FTS_FIFO_READALL;
	u8 ev[FTS_EVENT_SIZE + 1];	/* venus_fts_xfer 会读 rx_len + 1 字节 */
	int ret, i;

	for (i = 0; i < FTS_MAX_EVENTS; i++) {
		ret = venus_fts_xfer(ts, &cmd, 1, ev, FTS_EVENT_SIZE);
		if (ret)
			return ret;
		if (ev[0] == FTS_EVT_NOEVENT)
			break;
		memcpy(events + i * FTS_EVENT_SIZE, ev, FTS_EVENT_SIZE);
	}
	*count = i;

	return 0;
}

/* ---------- 上电 / 复位 ---------- */

static void venus_fts_power_cycle(struct venus_fts *ts)
{
	/* 复位保持有效（reset-gpios 是 ACTIVE_LOW，set(1) = 物理低） */
	gpiod_set_value_cansleep(ts->reset_gpio, 1);

	/*
	 * 只有确实上过电才关一次；否则 regulator 框架会报
	 * "unbalanced disables"（冷启动与热重载都出现过）。
	 */
	if (ts->powered) {
		regulator_disable(ts->supplies[1].consumer);
		regulator_disable(ts->supplies[0].consumer);
		ts->powered = false;
		msleep(20);
	}

	regulator_enable(ts->supplies[0].consumer);	/* vdd 1.8V */
	msleep(2);
	regulator_enable(ts->supplies[1].consumer);	/* avdd 3.3V */
	ts->powered = true;
	msleep(6);
	msleep(10);

	/* 释放复位 */
	gpiod_set_value_cansleep(ts->reset_gpio, 0);
	msleep(10);

	/* 复位脉冲 */
	gpiod_set_value_cansleep(ts->reset_gpio, 1);
	msleep(12);
	gpiod_set_value_cansleep(ts->reset_gpio, 0);
	msleep(5);
}

/* ---------- 协议步骤 ---------- */

static int venus_fts_wait_ready(struct venus_fts *ts)
{
	u8 ev[FTS_EVENT_SIZE];
	int i, ret;

	for (i = 0; i < 200; i++) {
		ret = venus_fts_read_event(ts, ev);
		if (ret)
			return ret;
		if (ev[0] == FTS_EVT_CONTROLLER_READY) {
			dev_info(ts->dev, "venus-fts: 芯片就绪（第 %d 次轮询）\n", i);
			return 0;
		}
		if (ev[0] == FTS_EVT_ERROR)
			dev_warn(ts->dev, "venus-fts: 错误事件 [%*ph]\n",
				 FTS_EVENT_SIZE, ev);
		msleep(10);
	}

	return -ETIMEDOUT;
}

static int venus_fts_read_sysinfo(struct venus_fts *ts)
{
	u8 load[3] = { FTS_CMD_SYSTEM, FTS_SYS_CMD_LOAD_DATA, FTS_LOAD_SYS_INFO };
	u8 rd[3] = { FTS_CMD_FRAMEBUFFER_R, 0x00, 0x00 };
	u8 info[FTS_SYSINFO_SIZE];
	int ret;

	ret = venus_fts_write(ts, load, sizeof(load));
	if (ret)
		return ret;
	msleep(20);

	ret = venus_fts_xfer(ts, rd, sizeof(rd), info, sizeof(info));
	if (ret)
		return ret;

	/* 厂商校验：data[0] 是头部签名 0xA5，chip id 在 [10]=0x39 [11]=0x36 */
	if (info[0] != 0xa5)
		dev_warn(ts->dev, "venus-fts: sysinfo 签名异常 0x%02x\n", info[0]);

	dev_info(ts->dev,
		 "venus-fts: sysinfo 签名=0x%02x chipid=%02x%02x fwver=%02x.%02x 配置=%02x/%02x\n",
		 info[0], info[10], info[11], info[5], info[4], info[7], info[8]);

	return 0;
}

static int venus_fts_set_scan(struct venus_fts *ts, u8 mode, u8 settings)
{
	u8 cmd[3] = { FTS_CMD_SCAN_MODE, mode, settings };

	return venus_fts_write(ts, cmd, sizeof(cmd));
}

/*
 * 按当前模式选择轮询间隔（调用方持有 ts->lock）。定时器在等就提前到此刻，这样从手势
 * 模式回到 active 扫描后第一次读事件不用再等完原来的长间隔；如果轮询正在跑，它会在
 * venus_fts_poll 里按新间隔续期。
 */
static void venus_fts_apply_poll_rate(struct venus_fts *ts)
{
	unsigned int want = ts->gesture_mode ? FTS_POLL_GESTURE_MS : FTS_POLL_ACTIVE_MS;

	if (want != ts->poll_ms) {
		dev_info(ts->dev, "venus-fts: poll interval %u -> %u ms (%s)\n",
			 ts->poll_ms, want, ts->gesture_mode ? "gesture" : "active");
		ts->poll_ms = want;
	}
	if (!ts->suspended)
		mod_delayed_work(system_wq, &ts->poll_work, 0);
}

/* ---------- 双击唤醒（ST FTS 手势模式） ---------- */

/* 清掉所有 MT 槽位，避免熄屏/切 scan mode 时残留按下状态把 libinput 卡住 */
static void venus_fts_release_all(struct venus_fts *ts)
{
	int i;

	for (i = 0; i < FTS_MAX_FINGERS; i++) {
		input_mt_slot(ts->input, i);
		input_mt_report_slot_state(ts->input, MT_TOOL_FINGER, false);
	}
	input_report_key(ts->input, BTN_TOUCH, 0);
	input_sync(ts->input);
}

/*
 * 厂商标定：双击是 GEST_ID_DBLTAP=0x05，掩码字节 bit5=0x20（ftsGesture.c/fromIDtoMask）。
 * enable : 0xA2 03 20 00 00 00  -> 0xA0 01 (LOW_POWER，2 字节)
 * disable: 0xA2 03 00 00 00 00  -> 0xA0 00 01 (ACTIVE + MULTI_TOUCH)
 */
static int venus_fts_set_gesture_mode(struct venus_fts *ts, bool enable)
{
	u8 feat_en[6] = { 0xA2, 0x03, 0x20, 0x00, 0x00, 0x00 };
	u8 feat_off[6] = { 0xA2, 0x03, 0x00, 0x00, 0x00, 0x00 };
	u8 lp[2] = { 0xA0, 0x01 };
	u8 active[3] = { 0xA0, 0x00, 0x01 };
	int ret;

	mutex_lock(&ts->lock);
	if (!ts->ready) {
		ret = -ENODEV;
		goto out;
	}
	venus_fts_release_all(ts);
	if (enable) {
		ret = venus_fts_write(ts, feat_en, sizeof(feat_en));
		if (!ret) {
			msleep(10);
			ret = venus_fts_write(ts, lp, sizeof(lp));
		}
		if (!ret) {
			ts->gesture_mode = true;
			dev_info(ts->dev, "venus-fts: double-tap gesture ON (LP scan)\n");
			venus_fts_apply_poll_rate(ts);
		} else {
			dev_err(ts->dev, "venus-fts: double-tap ON failed %d\n", ret);
		}
	} else {
		ret = venus_fts_write(ts, feat_off, sizeof(feat_off));
		if (!ret) {
			msleep(10);
			ret = venus_fts_write(ts, active, sizeof(active));
		}
		if (!ret) {
			ts->gesture_mode = false;
			dev_info(ts->dev, "venus-fts: double-tap gesture OFF (active scan)\n");
			venus_fts_apply_poll_rate(ts);
		} else {
			dev_err(ts->dev, "venus-fts: double-tap OFF failed %d\n", ret);
		}
	}
out:
	mutex_unlock(&ts->lock);
	return ret;
}

static ssize_t double_tap_show(struct device *dev,
			       struct device_attribute *attr, char *buf)
{
	struct venus_fts *ts = spi_get_drvdata(to_spi_device(dev));

	return sysfs_emit(buf, "%d\n", ts->gesture_mode ? 1 : 0);
}

static ssize_t double_tap_store(struct device *dev,
				struct device_attribute *attr,
				const char *buf, size_t count)
{
	struct venus_fts *ts = spi_get_drvdata(to_spi_device(dev));
	bool en;
	int ret;

	ret = kstrtobool(buf, &en);
	if (ret)
		return ret;
	ret = venus_fts_set_gesture_mode(ts, en);
	return ret ? ret : count;
}
static DEVICE_ATTR_RW(double_tap);

/* ---------- 事件上报 ---------- */

static void venus_fts_report_touch(struct venus_fts *ts, const u8 *ev)
{
	u8 id = (ev[1] & 0xf0) >> 4;
	u8 type = ev[1] & 0x0f;
	u16 x = ((ev[3] & 0x0f) << 8) | ev[2];
	u16 y = (ev[4] << 4) | ((ev[3] & 0xf0) >> 4);
	u8 major = ((ev[0] & 0x0c) << 2) | ((ev[6] & 0xf0) >> 4);
	u8 minor = ((ev[7] & 0xc0) >> 2) | (ev[6] & 0x0f);
	s8 angle = (s8)ev[5];

	if (id >= FTS_MAX_FINGERS)
		return;

	if (type == FTS_TOUCH_TYPE_HOVER) {
		input_report_abs(ts->input, ABS_X, x);
		input_report_abs(ts->input, ABS_Y, y);
		input_report_abs(ts->input, ABS_DISTANCE, 1);
		input_sync(ts->input);
		return;
	}

	if (type != FTS_TOUCH_TYPE_FINGER && type != FTS_TOUCH_TYPE_GLOVE)
		return;

	if (x > ts->x_max)
		x = ts->x_max;
	if (y > ts->y_max)
		y = ts->y_max;

	input_mt_slot(ts->input, id);
	input_mt_report_slot_state(ts->input, MT_TOOL_FINGER, true);
	input_report_abs(ts->input, ABS_MT_POSITION_X, x);
	input_report_abs(ts->input, ABS_MT_POSITION_Y, y);
	input_report_abs(ts->input, ABS_MT_TOUCH_MAJOR, major);
	input_report_abs(ts->input, ABS_MT_TOUCH_MINOR, minor);
	input_report_abs(ts->input, ABS_MT_ORIENTATION, angle);
	input_sync(ts->input);
}

static void venus_fts_report_release(struct venus_fts *ts, const u8 *ev)
{
	u8 id = (ev[1] & 0xf0) >> 4;

	if (id >= FTS_MAX_FINGERS)
		return;

	input_mt_slot(ts->input, id);
	input_mt_report_slot_state(ts->input, MT_TOOL_FINGER, false);
	input_sync(ts->input);
}

static void venus_fts_handle_events(struct venus_fts *ts)
{
	static u8 events[FTS_EVENT_SIZE * FTS_MAX_EVENTS];
	int count, i, ret;

	ret = venus_fts_read_all(ts, events, &count);
	if (ret) {
		dev_err(ts->dev, "venus-fts: 读事件失败 %d\n", ret);
		return;
	}

	for (i = 0; i < count; i++) {
		u8 *ev = &events[i * FTS_EVENT_SIZE];

		switch (ev[0]) {
		case FTS_EVT_ENTER_POINT:
		case FTS_EVT_MOTION_POINT:
			if (ts->log_budget > 0) {
				ts->log_budget--;
				dev_info(ts->dev, "venus-fts: 触摸事件 [%*ph]\n",
					 FTS_EVENT_SIZE, ev);
			}
			venus_fts_report_touch(ts, ev);
			break;
		case FTS_EVT_LEAVE_POINT:
			venus_fts_report_release(ts, ev);
			break;
		case FTS_EVT_USER_REPORT:
			/* 0x53 0x02 0x05 = EVT_ID_USER_REPORT / EVT_TYPE_USER_GESTURE / GEST_ID_DBLTAP */
			if (ev[1] == 0x02 && ev[2] == 0x05) {
				dev_info(ts->dev, "venus-fts: double-tap detected, reporting KEY_WAKEUP\n");
				input_report_key(ts->input, KEY_WAKEUP, 1);
				input_sync(ts->input);
				input_report_key(ts->input, KEY_WAKEUP, 0);
				input_sync(ts->input);
			} else {
				dev_dbg(ts->dev, "venus-fts: user report [%*ph]\n",
					FTS_EVENT_SIZE, ev);
			}
			break;
		case FTS_EVT_STATUS_UPDATE:
			/* 0x43 0x01 = EVT_TYPE_STATUS_ECHO：固件对命令的应答（含原命令前几字节） */
			dev_info(ts->dev, "venus-fts: status update [%*ph]\n",
				 FTS_EVENT_SIZE, ev);
			break;
		case FTS_EVT_ERROR:
			dev_warn(ts->dev, "venus-fts: 错误事件 [%*ph]\n",
				 FTS_EVENT_SIZE, ev);
			break;
		default:
			break;
		}
	}
}

static void venus_fts_poll(struct work_struct *work)
{
	struct venus_fts *ts = container_of(work, struct venus_fts, poll_work.work);
	unsigned long next;
	bool suspended;

	mutex_lock(&ts->lock);
	if (ts->ready && !ts->suspended)
		venus_fts_handle_events(ts);
	/* 在锁内取间隔：与 venus_fts_apply_poll_rate 串行，模式切换后第一次续期就是新值 */
	next = msecs_to_jiffies(ts->poll_ms);
	suspended = ts->suspended;
	mutex_unlock(&ts->lock);

	/* 系统挂起期间不再续期；venus_fts_resume() 会把轮询重新拉起来 */
	if (!suspended)
		schedule_delayed_work(&ts->poll_work, next);
}

static irqreturn_t venus_fts_irq(int irq, void *data)
{
	struct venus_fts *ts = data;

	mutex_lock(&ts->lock);
	if (ts->ready)
		venus_fts_handle_events(ts);
	mutex_unlock(&ts->lock);

	return IRQ_HANDLED;
}

/* ---------- probe / remove ---------- */

static int venus_fts_probe(struct spi_device *spi)
{
	static const char * const supply_names[] = { "vdd", "avdd" };
	struct venus_fts *ts;
	struct device *dev = &spi->dev;
	int ret;

	ts = devm_kzalloc(dev, sizeof(*ts), GFP_KERNEL);
	if (!ts)
		return -ENOMEM;

	ts->spi = spi;
	ts->dev = dev;
	ts->x_max = 1439;
	ts->y_max = 3199;
	mutex_init(&ts->lock);

	ts->num_supplies = ARRAY_SIZE(supply_names);
	ts->supplies = devm_kcalloc(dev, ts->num_supplies,
				    sizeof(*ts->supplies), GFP_KERNEL);
	if (!ts->supplies)
		return -ENOMEM;
	for (ret = 0; ret < ts->num_supplies; ret++)
		ts->supplies[ret].supply = supply_names[ret];

	ret = devm_regulator_bulk_get(dev, ts->num_supplies, ts->supplies);
	if (ret)
		return dev_err_probe(dev, ret, "取触摸电源失败\n");

	ts->reset_gpio = devm_gpiod_get(dev, "reset", GPIOD_OUT_HIGH);
	if (IS_ERR(ts->reset_gpio))
		return dev_err_probe(dev, PTR_ERR(ts->reset_gpio), "取 reset gpio 失败\n");

	ts->input = devm_input_allocate_device(dev);
	if (!ts->input)
		return -ENOMEM;

	ts->input->name = "venus-fts-ts";
	ts->input->id.bustype = BUS_SPI;
	input_set_abs_params(ts->input, ABS_MT_POSITION_X, 0, ts->x_max, 0, 0);
	input_set_abs_params(ts->input, ABS_MT_POSITION_Y, 0, ts->y_max, 0, 0);
	input_set_abs_params(ts->input, ABS_MT_TOUCH_MAJOR, 0, 4095, 0, 0);
	input_set_abs_params(ts->input, ABS_MT_TOUCH_MINOR, 0, 4095, 0, 0);
	input_set_abs_params(ts->input, ABS_MT_ORIENTATION, -128, 127, 0, 0);
	input_set_abs_params(ts->input, ABS_X, 0, ts->x_max, 0, 0);
	input_set_abs_params(ts->input, ABS_Y, 0, ts->y_max, 0, 0);
	input_set_abs_params(ts->input, ABS_DISTANCE, 0, 1, 0, 0);
	input_set_capability(ts->input, EV_KEY, BTN_TOUCH);
	input_set_capability(ts->input, EV_KEY, KEY_WAKEUP);

	ret = input_mt_init_slots(ts->input, FTS_MAX_FINGERS, INPUT_MT_DIRECT);
	if (ret)
		return ret;

	spi_set_drvdata(spi, ts);

	/* 中断先申请但不自动使能：芯片没起来时 INT 常低会造成中断风暴 */
	ts->irq = spi->irq;
	ret = devm_request_threaded_irq(dev, ts->irq, NULL, venus_fts_irq,
					IRQF_ONESHOT | IRQF_NO_AUTOEN,
					"venus-fts", ts);
	if (ret)
		return dev_err_probe(dev, ret, "申请中断失败\n");

	venus_fts_power_cycle(ts);

	ret = venus_fts_wait_ready(ts);
	if (ret) {
		dev_err(dev, "venus-fts: 等不到 controller-ready，放弃注册中断\n");
		return ret;
	}

	venus_fts_read_sysinfo(ts);

	/* 厂商 fts_mode_handler 的 "Sense ON" 是 setScanMode(ACTIVE, 0x01)：
	 * settings=0x01 才真正开启扫描，0x00 只是保持寄存器值 */
	ret = venus_fts_set_scan(ts, FTS_SCAN_MODE_ACTIVE, 0x01);
	if (ret) {
		dev_err(dev, "venus-fts: 开扫描失败 %d\n", ret);
		return ret;
	}

	ret = input_register_device(ts->input);
	if (ret)
		return ret;

	/* 先初始化轮询，再暴露 double_tap：写 double_tap 会调用 venus_fts_apply_poll_rate */
	ts->log_budget = 0;
	ts->poll_ms = FTS_POLL_ACTIVE_MS;
	INIT_DELAYED_WORK(&ts->poll_work, venus_fts_poll);

	ret = device_create_file(dev, &dev_attr_double_tap);
	if (ret)
		dev_warn(dev, "venus-fts: cannot create double_tap sysfs: %d\n", ret);

	mutex_lock(&ts->lock);
	ts->ready = true;
	mutex_unlock(&ts->lock);

	/*
	 * 本项目 2026-12-14 的实测改动（相对 zhyiheihei/venus-mainline 的原样副本）：**不启用中断**，
	 * 改为 20 ms 轮询。参考仓库走的是中断，并且在那里可用；但在这台机器、这份整合设备树上，
	 * enable_irq() 之后内核就失去响应（boot v6 实测，console=ttyGS0 录到 probe 停在
	 * input_register_device() 之后、始终没有打印下面这句 dev_info；INT 是电平触发 LOW，gpio23
	 * 在芯片未上电时被下拉读低）。芯片本身是好的：第 1 次轮询就 controller-ready，
	 * sysinfo 签名=0xa5 chipid=3936，输入设备 venus-fts-ts 已注册。
	 * 这里保留中断的申请（IRQF_NO_AUTOEN，不会触发），只把事件来源换成轮询；中断路径的代码原样
	 * 留着，等 INT 脚的上下拉 / 电平问题查清后再切回去。（2026-12-16 试过中断版：没死机，但
	 * 熄屏再点亮后触摸失效，已回退。）轮询间隔随模式变化，见 venus_fts_apply_poll_rate。
	 */
	schedule_delayed_work(&ts->poll_work, msecs_to_jiffies(ts->poll_ms));

	dev_info(dev, "venus-fts: 触屏已启用（%s，double-tap 支持），轮询 %u ms（手势模式 %u ms），中断未启用\n",
		 ts->input->name, ts->poll_ms, (unsigned int)FTS_POLL_GESTURE_MS);
	return 0;
}

static void venus_fts_remove(struct spi_device *spi)
{
	struct venus_fts *ts = spi_get_drvdata(spi);

	mutex_lock(&ts->lock);
	ts->ready = false;
	mutex_unlock(&ts->lock);

	device_remove_file(&spi->dev, &dev_attr_double_tap);
	cancel_delayed_work_sync(&ts->poll_work);
	/* 中断从未启用（见 probe），这里不需要 disable_irq —— 对未启用的中断调用它会打 WARN */
	venus_fts_set_scan(ts, 0x01 /* LOW_POWER */, 0x00);
	if (ts->powered) {
		regulator_disable(ts->supplies[1].consumer);
		regulator_disable(ts->supplies[0].consumer);
		ts->powered = false;
	}
}

static int venus_fts_suspend(struct device *dev)
{
	struct venus_fts *ts = spi_get_drvdata(to_spi_device(dev));

	mutex_lock(&ts->lock);
	ts->suspended = true;
	mutex_unlock(&ts->lock);

	/* 等可能正在运行的一次轮询结束，之后不会再被续期 */
	cancel_delayed_work_sync(&ts->poll_work);
	return 0;
}

static int venus_fts_resume(struct device *dev)
{
	struct venus_fts *ts = spi_get_drvdata(to_spi_device(dev));

	mutex_lock(&ts->lock);
	ts->suspended = false;
	if (ts->ready)
		schedule_delayed_work(&ts->poll_work, 0);
	mutex_unlock(&ts->lock);
	return 0;
}

static const struct dev_pm_ops venus_fts_pm_ops = {
	SET_SYSTEM_SLEEP_PM_OPS(venus_fts_suspend, venus_fts_resume)
};

static const struct of_device_id venus_fts_of_match[] = {
	{ .compatible = "st,venus-fts" },
	{ }
};
MODULE_DEVICE_TABLE(of, venus_fts_of_match);

static const struct spi_device_id venus_fts_spi_id[] = {
	{ "venus-fts", 0 },
	{ }
};
MODULE_DEVICE_TABLE(spi, venus_fts_spi_id);

static struct spi_driver venus_fts_driver = {
	.probe = venus_fts_probe,
	.remove = venus_fts_remove,
	.id_table = venus_fts_spi_id,
	.driver = {
		.name = "venus-fts-ts",
		.pm = &venus_fts_pm_ops,
		.of_match_table = venus_fts_of_match,
	},
};
module_spi_driver(venus_fts_driver);

MODULE_DESCRIPTION("ST FTS touchscreen for Xiaomi Mi 11 (venus), SPI");
MODULE_LICENSE("GPL");
