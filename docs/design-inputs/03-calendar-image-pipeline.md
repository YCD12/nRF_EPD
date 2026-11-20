# 03 · 日历渲染 / 字模 / 农历数据 与 图片传输链路（lite 设计输入）

> 团队 `calendar-image` 的权威输入，供 Lead 综合 lite 固件设计文档。
> 只读源码得出；所有数字标注出处（相对路径 + 行号）；查不到或有假设的明确写「未验证/假设」。
>
> 基线构建：`_build/nrf52811_xxaa.out/.bin`（2026-11-10 18:00，分支 dev）。
> `arm-none-eabi-size` 实测：`.`text 55,712 / `.data` 220 / `.bss` 9,232 → BIN **55,932 B**，
> 应用区 57,344 B（56 KiB，`0x19000–0x27000`），余 **1,412 B**；静态 RAM **9,452 B**，
> 加 2,048 B 栈保留 = 11,500 B，对 15,656 B RAM 预算余 **4,156 B**。
> 预算常量出处：`Makefile.nRF52_linux:326-328`、`Makefile.nRF52_linux:480-501`；
> 应用区/保留区地址见 `docs/internal-flash-8k-20261008.md:15-20`；镜像占用见
> `_build/nrf52811_xxaa-v0x21-release.json`（`application.occupied_bytes = 55932`）。

---

## 0. 阅读约定 / 现状一句话

- **现状**（完整固件）：日历页 = 外置 SPI Flash（FM25Q04B，512 KiB）上的
  `ERS1` 包 → `UIR2` 布局 + `CAL1` 农历/节气/节日/节假日资料 + `FPK1` 字模（3 基础槽 + 可选待办第 4 槽）
  → 由 `DrawGUI()` 分页渲染成 3 色页（1,400 B 缓冲，69 页）→ 每页经
  `UC8179_Write_Image()` 写入面板 DTM1/DTM2 → `DRF` 全刷。
- **图片**：BLE `0x30 WRITE_BLOCK`（CRC16、可选 RLE、块 ACK/QUERY/RESET）把两平面
  96,000 B 直接流进面板 RAM，**不落盘**；网页发 `0x03 REFRESH` 触发全刷，再发 `0x04 SLEEP`
  让面板睡眠；广播超时后 SYSTEMOFF，屏幕靠电子纸自保持。
- **lite 目标**：只保留「日历 + 传图」；全部数据编译进内置 Flash rodata；禁用外置 Flash；
  无时钟模式；仅全刷；可变数据（配置/标注/可选子集字模/节假日表）放 8 KiB 应用数据保留区。

---

## 1. 现状渲染链逐元素拆解

### 1.1 资源格式与读取层（谁提供数据）

| 包 | 布局/版本 | 固件消费者 | 关键代码 |
|---|---|---|---|
| `ERS1` 外层（每分区一份） | 32 B 头：`magic/ABI+id/revision/length/crc32/RS_CAPACITY/头CRC/commit`；提交靠最后 4 B 写 `0xA55AC33C` | `resource_store.c` | `EPD/storage/resource_store.h:8-13`、`EPD/storage/resource_store.c:98-111`（头校验）、`:244-278`（begin：先失效旧头再擦）、`:346-370`（commit：全包 CRC32 + 回读 + 最后写 commit） |
| 分区表（ID 1） | 每项 16 B：`id:u16,type:u16,offset:u32,size:u32,schema:u16,flags:u16` | 挂载时校验 | `EPD/storage/resource_store.c:58-96`；分区常量 `EPD/storage/resource_layout.h:4-32` |
| `UIR2`（分区 6） | 16 B 头（magic=`UIR2`, ver=2, count, 800, 480, 记录长 32, 0）+ `count×32 B` 组件 + 参数（`i16[]`）+ 文本模板流；总长 2,541 B / 46 组件（默认工程） | `ui_resources.c` → `DrawResourceScene()` | `GUI/ui_resources.c:144-209`；格式说明 `docs/display-resources-uir2.md:65-69` |
| `CAL1`（分区 5） | 16 B 头（magic=`CAL1`, ver=1, 16 sections, year_min, year_max, holiday_year, 0）+ 16×16 B 节表 + 各节数据；默认 payload **1,436 B** | `calendar_resources.c` → `Lunar.c`/`GUI.c` | `GUI/calendar_resources.c:19-71`；生成器 `tools/resource_pack.py:153-237`；实测 payload 见 `output/external-resources-r1/calendar.json`（`payload_bytes: 1436`） |
| `FPK1`（分区 7） | 8 B 头（magic=`FPK1`, ver=1, count）+ 每槽 16 B（offset,length,crc32,key）+ 字模 blob；默认 payload **9,590 B**（目录 56 B + 9,534 B 字模） | `font_store.c` → `GFX_setExternalFont()` | `EPD/storage/font_store.c:11-15,117-173`、`:217-324`（结构/字形记录校验）；实测 `output/external-resources-r1/fonts.json`（`payload_bytes: 9590`） |
| 标注 `ANNO` v1（分区 3） | 16 B 头（`ANNO`,ver=1,rec_size=16,count,保留 8 B 必须 0）+ `count×16 B` 记录 | `calendar_annotations.c`（RAM 镜像）+ `calendar_annotations_store.c`（持久化） | `GUI/calendar_annotations.h:8-28`、`GUI/calendar_annotations.c:131-196,261-296,336-375` |
| 配置 `EPC1`（分区 2） | 14 B `epd_config_t`，外层 `REC1` 16 B 头（magic/schema/header_size/length/flags/data_crc） | `EPD_config.c` | `EPD/board/EPD_config.h:12-27`、`EPD/storage/persistent_record.h:9-17`、`persistent_record.c:23-105` |
| 待办 `TODO` v1/v2（分区 9） | 16 B 头 + 记录 80 B/条；lite 删除 | `todo_items.c` | `GUI/todo_items.c:13-20`、`docs/todo-calendar.md` |

外置 Flash 分区（`EPD/storage/resource_layout.h:3-32`）：
容量 512 KiB；分区表 4 KiB / 配置 4 KiB / 标注 4 KiB / 更新状态 4 KiB / 日历 16 KiB /
UI 64 KiB / 字库 256 KiB / 待办 4 KiB / 保留 156 KiB。当前默认资源实际只占 ~25 KiB。

**字模三基础槽**（`GUI/fonts.h:44-53`，文件 `html/resources/fonts/*.bin`，host fixture 同字节）：

| 槽 | 文件 | 字节 | 字形数 | max 字宽×字高 | ascent/descent | 用途（默认布局） |
|---|---|---:|---:|---|---|---|
| 0 WQY9 | `u8g2_font_wqy9_t_lunar.bin` | 4,315 | 228 | 12×12 | 8 / -2 | 顶部干支/农历/电压/SSID 行、休/班、标注小字 |
| 1 WQY12 | `u8g2_font_wqy12_t_lunar.bin` | 4,830 | 142 | 16×16 | 11 / -3 | 星期栏、农历日/节日/节气副标题、年月单位字、标题大日期字 |
| 2 HELVB18 | `u8g2_font_helvB18_tn.bin` | 389 | 18 | 13×22 | 19 / -5 | 公历日数字、标题年/月数字 |
| 3 TODO | 网页生成，存 FPK1 第 4 槽 | 2–9.9 KB | — | — | — | lite 删除（`html/js/ui_tools/default_fonts.js`、`tests/dynamic-font-pack-*.bin`） |

字模槽几何常量：`GUI/font_geometry.c:4-8`（`{12,12,0,-2,8,-2,10,-1,13}` 等）。
字符集覆盖：`GUI/fonts.h:27-42`（ASCII 32–128、正~腊月/闰、初一~三十、星期…、生肖、干支、
24 节气、年月日/离还有天/℃、公历/农历节日名、休班）。实测 WQY9/WQY12 各含 **132 个 Unicode 汉字**
+ ASCII 记录（WQY9 94 个 ASCII 字形，WQY12 20 个数字/减号字形）—见 §7 测试基线。

### 1.2 渲染入口与分页机制（怎么合成整屏）

```
DrawGUI(gui_data_t*, buffer_callback cb, void*)            GUI/GUI.c:673-731
 ├─ resource_store_render_begin()  一次性挂载/重试（:675）
 ├─ ui_resources_retry_init(); calendar_resources_retry_init()  (:682-683)
 ├─ transformTime(timestamp,&tm)  + LUNAR_SolarToLunar()   (:686, :703-704)
 ├─ color==2 → GFX_begin_3c(800,480,0)  （固定 800×480 三色） (:693-700)
 ├─ GFX_firstPage(); do {                      (:708-724)
 │    GFX_fillScreen(WHITE)
 │    DrawResourceScene(tm, Lunar, data)        # 按 UIR2 组件顺序、逐组件裁剪+分页裁剪
 │  } while (GFX_nextPage(gfx, cb, ctx));       # 每页 7 行（黑 700 B + 红 700 B）
 └─ GFX_end()
回调 cb = epd->drv->write_image = UC8179_Write_Image   EPD/service/epd_service_display.c:182
```

- 页缓冲：`#define GFX_PAGE_BUFFER_SIZE 1400U`（`GUI/Adafruit_GFX.h:21`），静态 `s_gfx_buffer`
  （`GUI/Adafruit_GFX.c:125`）。三色模式页高 = `1400/(800/8)/2 = 7` 行；
  `total_pages = ceil(480/7) = 69`（`GUI/Adafruit_GFX.c:143-151,176-190`）。
  每个回调把 7 行 ×100 B 的黑/红平面交给驱动写面板窗（`GFX_nextPage` `:266-291`）。
- 组件级裁剪：`DrawResourceScene()` 先按 `data->mode` 位图、`UI_FLAG_HIDDEN`、
  `UI_FLAG_SYNC_ONLY`、节气提前/当天条件过滤，再 `gui_page_hits(gfx,c->y,c->y+c->h)`
  跳过与本页无交集的组件（`GUI/ui_render.h:320-340`；`GUI/GUI.c:45-49`）。
- 每组件设置 GFX 裁剪矩形（`ui_render.h:342-346`），分派到 6 种 `ui_component_kind_t`
  （`ui_render.h:347-372`）：`UI_KIND_TEXT/LINE/WEEK/GRID/CLOCK/TODO`。
- `GFX_nextPage` 后 `GFX_fillScreen(WHITE)` 清页，因此**跨页状态不允许**；重绘同一逻辑元素
  在多个页里重复发生，必须保持幂等。
- 渲染有效性：`s_render_valid` + `resource_store_render_valid()` + `font_frame_io_error`
  任一失败 → 整帧不提交（`GUI/GUI.c:719-730`，`EPD/service/epd_service_display.c:182-186`）。
  lite 全部数据在 rodata 后，这条路径只需覆盖「标注/内置 Flash 读失败」。

### 1.3 日历页（mode 1）逐显示元素拆解

默认布局 `resources/ui-layout.json` 中 mode 1 共 **10 个组件**（id 1,2,3,24,25,26,27,42,43,44）：
组件统计见 §2.2；坐标/字体/颜色见下表。绘制主函数 `DrawMonthGrid()` = `GUI/GUI.c:342-504`。

| # | 显示元素 | 数据来源（组件/字段/槽） | 绘制函数与关键代码 | 尺寸/位置约束（默认值） |
|---|---|---|---|---|
| 1 | 年月标题（红数字+黑单位） | 组件 1 `UI_KIND_TEXT`，模板 `{c2}{year}{f1}年{c0}{f0}{month}{f1}月`；`{year}/{month}` 来自 `tm`（`ui_render.h:157-166`） | `DrawResourceText()` `GUI/ui_render.h:263-318`（先测宽后画，2 遍） | rect(10,8,280,32)，baseline 28；fonts=[2,1,0]→数字 HELVB18、单位 WQY12；色 fg=0 黑/bg=1 白/accent=2 红 |
| 2 | 干支+生肖行 | 组件 24 模板含 `{stem}{branch}`、`{zodiac}`；数据 `Lunar.c` 取 `Lunar->Year` 取模（`GUI/Lunar.c:325-352`），字符串来自 CAL1 第 5/6/7 节 | `DrawResourceText()` | rect(230,8,360,16)，baseline 16，font WQY9 |
| 3 | 农历月日+ISO 周 | 组件 25 模板含 `{lunar_month}{lunar_day}`、`{week}`；农历由 `LUNAR_SolarToLunar()`（`GUI/Lunar.c:206-308`）从 CAL1 第 9/10 节解码；ISO 周 `GetWeekOfYear()`（`GUI/GUI.c:236-283`）纯整数计算 | `DrawResourceText()` | rect(230,24,360,16)，baseline 14，font WQY9 |
| 4 | 电压 | 组件 26 模板 `{voltage}V`；token 由 `data->voltage_mv` + `voltage_decimals=1` 格式化（`ui_render.h:201-213`）；电压来自每次全刷前 `EPD_ReadVoltage()`（`EPD/hal/EPD_driver.c:497-539`） | `DrawResourceText()` | rect(610,8,178,24)，baseline 17，font WQY9 |
| 5 | 设备名（SSID） | 组件 27 模板 `{ssid}`；`epd_fill_device_name()` 把 GAP 名写进 `gui_data_t.ssid`（`EPD/service/epd_service_display.c:230-236`） | `DrawResourceText()` | rect(610,24,178,18)，baseline 14，font WQY9 |
| 6 | 星期栏（7 列，周末红底） | 组件 2 `UI_KIND_WEEK`；名字来自 CAL1 第 4 节 `CAL_RES_WEEKDAY_NAMES`（`LUNAR_WeekdayName`，`GUI/Lunar.c:74`）；列顺序用 `data->week_start` | `DrawWeekHeader()` `GUI/GUI.c:296-318` | rect(10,44,780,32)；`col_w=111(780/7)`、余 3 px 加最后一列；baseline=`(32-fontH)/2+ascent+1`；weekday_bg=0 黑、weekend_bg=2 红、字色白 |
| 7 | 月历网格（虚线） | 组件 3 `UI_KIND_GRID` 的参数 `grid_dot/grid_gap/grid_color` | `DrawMonthGrid()` 内部 `GFX_drawDottedLine`（`GUI/GUI.c:359-366`） | rect(10,84,780,386)，`cell_w=111`（7×111=777，右侧 3 px 空白）；横线 `month_day_rows-1` 条、竖线 6 条 |
| 8 | 公历日数字 | 组件 3 font_primary=2（HELVB18）；值=`tm` 的当月日 i+1；周末色 `weekend_color=2`（红），非周末 `foreground` | `GUI.c:387-399`（`fillCircle` 今日底 + `GFX_write` 数字） | 格子几何 `calendar_grid_compute()`/`calendar_grid_cell()`（`GUI/calendar_grid.h:71-102`）；`cell_h=386/rows`（5 行 77、6 行 64）；数字框 2×date_half(13)=26 px 宽 |
| 9 | 今天标记 | 当天 `day==tm_mday`：accent 圆 + 反白字 | `GFX_fillCircle`（`GUI.c:387-390`） | 圆心 `(bx+13, by+13+today_y=-3)`，半径 `today_radius=26`（红盘，比日期框大） |
| 10 | 农历日 / 节气 / 节日 / 节假日名 | 优先级：**农历节日→除夕→母亲节/父亲节/感恩节→公历节日→24 节气→（农历初一显示月名，否则农历日名）**，见 `GetFestival()` `GUI.c:156-214`；数据来自 CAL1 第 8/12/13/14/16 节；名字字体 font_secondary=1（WQY12） | `GUI.c:419-439`（`GFX_setCursor(bx+(2*cr-width)/2, ty+fontH+label_gap)` 后 `GFX_puts`） | 副标题基线 = 日期基线 + HELVB18 高 24 + label_gap 3；节日色 `festival_color=2`（红） |
| 11 | 休/班标记 | 组件 3 font_tertiary=0（WQY9）；`calendar_resource_holiday()` 只匹配 `holiday_year` 单年（`GUI/calendar_resources.c:145-160`）；文本取组件 text[0]/text[1]=休/班（`GUI.c:482-484`）；颜色 `work_color=0`/`rest_color=2` | `GUI.c:457-487`（`calendar_holiday_mark()` 位置算法 `GUI/calendar_grid.h:150-177`） | 默认 `text_x=bx+31,text_y=by+3`；圆 `(bx+36,by-2) r=10`（向上溢出 12 px）；有角标时改到格子左下 |
| 12 | 日期标注（用户） | `calendar_annotations_get()` 二分查 RAM 镜像（`GUI/calendar_annotations.c:261-296`）；记录 16 B：year/month/day/flags(位置·字号·颜色)/label_len/label≤9 | 三种画法：**日期下方替换副标题**（`GUI.c:429-439`）、**右上角标**（`:441-455`）、**左下/右下红点**（`:489-502`，位置算法 `calendar_grid.h:180-202`） | 下方标签用 WQY12 或 WQY9（`annotation_small_font=0`/`annotation_large_font=1`）；角标右对齐、越界夹回；红点 r=3、dot_pad=8、dot_y=7；今日格先铺白边 |
| 13 | 校时提示浮层 | 组件 42/43/44，`modes=5`, `flags=2 (UI_FLAG_SYNC_ONLY)`；仅当 `year==2025 && month==1` 显示（`ui_render.h:328`） | `DrawResourceScene` 按条件绘制 | 框 rect(145,190,510,100) r=5；`SYNC TIME!` rect(165,200,470,32) baseline24 红色；URL rect(165,245,470,30) baseline24 |

补充：`{week}` 是 ISO-8601 周（`GUI.c:236-283`）；`{name_tail}`、`{battery}` 等 token 在日历页默认不用，
但 token 分发集中在 `ui_render.h:150-259`（21 个 token，定义 `GUI/ui_schema.h:4-25`）。
文字模板操作码：`1+token`、`2+字体引用`、`3+颜色`，其余为字面 UTF-8（`ui_render.h:277-314`、
`docs/display-resources-uir2.md:69`）。

### 1.4 农历 / 节气 / 节日 / 节假日数据流

```
tm(时间戳→transformTime, Lunar.c:662-691)
   │
   ├─ LUNAR_SolarToLunar(y,m,d)                        Lunar.c:206-308
   │    读 CAL1 第10节 solar_new_year[year_index]（u32：year:12|month:4|day:5 位域）
   │    读 CAL1 第 9节 lunar_month_days[year_index]（u32：leap:4|13 个月大小月位）
   │    儒略日差 → 逐月累减 → 闰月修正 → 农历月/日/年
   │
   ├─ GetFestival()                                    GUI.c:156-214
   │    CAL1 13 solar_festivals[15×12B: mon,day,name10]
   │    CAL1 14 lunar_festivals[11×12B: mon,day,name10]
   │    CAL1 16 special_names[5×10B] 除夕/母亲节/父亲节/感恩节/清明
   │    CAL1 12 jieqi_base_days[24] + 11 jieqi_year_bits[(years+1)×3]
   │    → GetJieQi()/GetJieQiStr()                      Lunar.c:476-598
   │
   └─ calendar_resource_holiday(year==holiday_year)     calendar_resources.c:145-160
         CAL1 15 holidays[39×u16: (work<<12)|(mon<<8)|day]（2026 年数据）
```

- CAL1 各节固定形状校验：`GUI/calendar_resources.c:21-61`（sizes/counts 两个常量表、年份数
  `years+2`/`(years+1)*3`、两表首项 = `year_min-1`）；默认 2025–2027、holiday_year=2026。
- 年份越界策略：`LUNAR_SolarToLunar`/`GetJieQi` 把 `calc_year` 夹到 `[year_min,year_max]`，
  即**超出范围复用 2025 数据**（农历显示错但不崩），`GUI/Lunar.h:16-17,57-61`。
- 节气修正表：每年 3 B，24 位对应 24 节气，1 = 修正；大寒/夏至/寒露/小雪在 <2044 年
  修正为 +1 天，其余 −1（`GUI/Lunar.c:476-514`）。
- 存数据的源代码级来源：`tools/dist/*.bin`（`lunar_month_days.bin` 28 B=7 年、`lunar_solar_1_1.bin`
  28 B=7 年、`lunar_jieqi_year_bits.bin` 18 B=6 年、各名字表、`holiday_adjustments.bin` 82 B）；
  生成 CAL1 用 `tools/resource_pack.py --calendar`（`:153-237`）。
  即仓库内可编译进固件的年份数据上限约 **2024–2029/2030**（详见 §3）。

### 1.5 日期标注链路

- 写入：BLE `0x24 SET_ANNOTATIONS`（`EPD/service/epd_service_cmd.c:336-376`）→
  `calendar_annotations_rx_write()` 分片拼进 1,040 B RAM 镜像（`GUI/calendar_annotations.c:336-375`）
  → 整包校验（排序、保留位、label≤9、最多 64 条，`:131-179`）→
  `calendar_annotations_store_save()`（`EPD/app/calendar_annotations_store.c:68-74`）→
  `REC1/ANC1` 写外置 Flash 分区 3 → 应用后 `annotations_store_applied()` →
  `epd_refresh_annotations()` 置 `force_full_refresh` 并请求刷新（`epd_service_cmd.c:311-324`）。
- 读取：`0x24 op=GET` → `0xA2` 分片通知（`calendar_annotations_notify_chunk()`，
  `GUI/calendar_annotations.c:377-399`；`docs/ble-protocol.md:271-277`）。
- 回退：任一分片 CRC/格式失败 → `fail_rx()` 隐藏实时镜像并请求重载（`:122-129,346-375`）；
  重载失败时隐藏标注但**不阻塞整帧**（`calendar_annotations_get` 返回 false）。
- RAM 常量：`m_live_words[CALENDAR_ANNOTATIONS_MAX_BYTES/4]` = (16+64×16)/4 = 260 words = **1,040 B**
  （`GUI/calendar_annotations.c:22`、`GUI/calendar_annotations.h:20-28`）。

### 1.6 分页 / 整页缓冲与 RAM 占用（现状实测 + 归属）

静态 RAM 合计 **9,452 B**（`.data` 220 + `.bss` 9,232）。主要项（DWARF 归属见
`output/work-20261104/size/report.md:344-367`，逐项在源码核实）：

| 项 | 字节 | 出处 |
|---|---:|---|
| `s_gfx_buffer`（分页绘制缓冲） | **1,400** | `GUI/Adafruit_GFX.h:21`、`GUI/Adafruit_GFX.c:125` |
| `m_components[64]`（UIR2 全部组件 RAM 展开） | **2,048** | `GUI/ui_resources.c:6`；`ui_component_t`=32 B 静态断言 `GUI/ui_resources.h:56` |
| `m_live_words`（标注 RAM 镜像） | **1,040** | `GUI/calendar_annotations.c:22` |
| `resource_transfer.m`（资源协议收发缓冲 2×244 B+状态） | 752 | `EPD/service/resource_transfer.c:11-20`、`resource_protocol.h:6` |
| `m_gui_gfx`（Adafruit_GFX 上下文+u8g2 状态） | 672 | `GUI/GUI.c:36` |
| `s_clock_old_window[512]`（时钟局刷 OLD 条带） | 512 | `EPD/app/epd_clock_refresh.c:18` |
| `m_items[32]+m_flags`（待办元数据） | 416 | `GUI/todo_items.c:13-14` |
| `m_update`（资源写事务，含 256 B 页缓冲） | 300 | `EPD/storage/resource_store.c:15-23` |
| `m_todo_ellipsis[256]` | 256 | `GUI/GUI.c:39` |
| `m_epd`（EPD 服务实例） | 180 | `main.c:116` |
| `m_sections[16]`（CAL1 节表） | 128 | `GUI/calendar_resources.c:12-13` |
| `font_store` 记录/区域/源/度量 | ~208 | `EPD/storage/font_store.c:43-52` |
| u8g2 字体字节缓存 256 + 字形缓存 ≈192 | ~448 | `GUI/u8g2_font.h:186-210`（`U8G2_FONT_CACHE_SIZE 256`、`U8G2_GLYPH_CACHE_SIZE 16`） |
| 其余（服务结构/队列/驱动/BLE/时钟/日志等） | ~1,090（差额） | 上表各项合计 8,360 B，9,452−8,360=1,092；报告同上（多项 ≤180 B） |

- **整页（96,000 B）从不在 MCU RAM**：3 色数据按 7 行/页流式产生并立刻写面板。
  因此日历渲染不需要 48 KiB/96 KiB 帧缓冲，`1,400 B` 分页即可。
- 栈：主路径 `main → ble_epd_on_timer/epd_gui_update → epd_perform_full_refresh → DrawGUI
  → DrawResourceScene → DrawResourceText`，其中 `DrawResourceText` 栈上有
  `char source[256] + value[96]` = **352 B**（`GUI/ui_render.h:266`），`DrawMonthGrid` 内有
  `char label[UI_TEXT_BYTES=256]`（`GUI/GUI.c:482`）等局部量；2,048 B 栈预留未实测峰值
  （**未验证**，见 `docs/flash-ram-optimization-20261104.md:179`）。
- 分页数量：69 页/整屏；每页两次 100 B×7 的 SPI 数据写入 + 一次 PTIN/PTL/PTOUT 命令序列
  （`EPD/driver/UC8179.c:343-372`）。整屏全刷的命令开销 = 69 组窗口命令（可选优化见 §4.6）。

### 1.7 时钟模式 / 局刷如何影响日历渲染

- 模式定义 `display_mode_t`：`MODE_PICTURE=0, MODE_CALENDAR=1, MODE_CLOCK_CALENDAR=2,
  MODE_CLOCK=3, MODE_TODO_CALENDAR=4, MODE_TODO=5`（`GUI/GUI.h:7-14`）。
  日历模式本身**不走局刷**：`epd_refresh_kind()` 只对时钟模式返回 `EPD_REFRESH_KIND_PARTIAL`
  （`EPD/app/epd_refresh_policy.c:61-80`），其余一律全刷。
- 局刷只用于时钟：`epd_clock_refresh_try()` 用 512 B OLD 条带 + `init_partial()/diff_push()/
  refresh_partial()`（`EPD/app/epd_clock_refresh.c:16-236`、`EPD/driver/UC8179.c:217-289`），
  RAM 代价 512 B + 每窗口 SPI。
- 刷新调度：1 Hz 定时器 `m_clock_timer_id`（`main.c:101,121,331-335,357,365-374`）→
  `ble_epd_on_timer()`（`EPD/service/EPD_service.c:865-966`）：
  - 跨日检测 `timestamp/86400` 变化 → `day_rolled`（`:905-927`）；
  - `MODE_CALENDAR`：`last_full_clear/86400 != current_day` → `force_update`（`:932-936`）；
  - `epd_refresh_schedule()`：日历周期判定=“与上次刷新不同天”（`epd_refresh_policy.c:30-39`），
    跨日强制全刷（`:41-43`）；
  - 同一分钟去重（`:49-54`，对时钟有效；日历靠“天桶”去重）。
- 全刷内部顺序（`epd_perform_full_refresh()`，`EPD/service/epd_service_display.c:135-227`）：
  `drv->init()`（复位+OTP 全刷寄存器配置，`UC8179.c:208-215`）→ 可选 `read_temp()`
  → `DrawGUI(...write_image)` 69 页 → `drv->refresh()`（`UC8179.c:186-206`：PON→DRF→
  delay(100)→WaitBusy≤30 s→POF）→ 成功后清 `force_full_refresh`、记 `last_full_clear`。
- 失败/让出：`epd_clock_refresh_must_yield()` 在传图/图片模式时让出（`epd_refresh_policy.h:53-58`）；
  失败置 `force_full_refresh` 并按 1/5/15/30 s 退避重试（`epd_service_display.c:26-67,416-426`）。
- 电量策略：≤2.80 V 低电保持（暂停周期刷新、LED 每 30 s 闪一次），<2.70 V 画最后一帧后 SYSTEMOFF
  （`EPD/app/epd_battery_policy.h:9-52`、`epd_service_display.c:102-132,444-469`）。

---

## 2. lite 固定版式日历建议（v1）

### 2.1 v1 元素保留 / 删除矩阵

| 元素/能力 | 建议 | 理由 |
|---|---|---|
| 年月标题（红数字+单位） | **保留** | 日历页必需；零新增数据（tm） |
| 星期栏（7 列，周末红） | **保留** | 必需；数据在 CAL1 第 4 节或并入 rodata |
| 月历网格 + 公历日 + 周末色 | **保留** | 核心 |
| 今天标记（红盘+反白） | **保留** | 用户识别“今天”的唯一方式 |
| 农历日 / 节气 / 公历农历节日 | **保留** | 产品卖点；数据量小（CAL1 固定部分 1,112 B） |
| 休/班节假日标记 | **保留，策略改为“内置 1 年 + 网页可更新年表”** | 每年公告，不能硬编码；见 §3 |
| 日期标注（下/角/点，≤9 B 标签） | **保留** | 差异化功能；可变数据进 8 KiB |
| 电压显示 | **保留（可配置开关）** | 低电提示有用；1 个 token |
| 设备名（SSID） | **删除（v1）/ 编译开关** | 去掉 `sd_ble_gap_device_name_get` 调用与 178×18 区域；多设备识别需求未确认 |
| 干支+生肖行、ISO 周 | **可选保留（建议保留干支/生肖，删 ISO 周）** | 纯文本，无数据成本；但占用顶部 16 px。Lead 可二选一 |
| 校时提示浮层 | **保留（精简：仅 “SYNC TIME!” + 网址两行）** | 未校时（默认 2025-01-01）时用户唯一指引 |
| 时钟模式（3）/分屏时钟（2）/待办（4,5） | **删除** | 明确需求；省 DrawClockFace 560 B + 局刷路径 + 待办 ~3 KB 级代码 |
| 局刷（OLD/NEW、init_partial、diff_push） | **删除** | 仅全刷；省 512 B RAM + ~600 B 代码 + LUT |
| 待办字模第 4 槽 / TODO v1/v2 | **删除** | 需求裁剪 |
| 4 色 / 6 色 / 旋转 / 多屏型 | **删除** | 已由 `GFX_FIXED_BWR_PANEL=1` 等裁剪；lite 只保留 UC8179 800×480 BWR |
| UIR2 运行时布局引擎（外置包解析/校验/热加载） | **删除，改为编译期静态表**（见 2.4） | 46 组件/2,541 B 的运行时布局为“可编辑”付代价；lite 固定版式不需要 |
| 外置 Flash 全部代码与资源协议（`0x26`） | **删除** | 需求；见 §5 的保留协议子集 |
| 农历年份动态更新（上传年表） | **v1 不保留**，改 OTA | 见 §3 方案对比 |

**与 8 KiB 可变存储 + 9.5 KB 基础字模预算的匹配**：基础字模 9,534 B + 日历资料 1,436 B +
lite 布局表约 0.8 KB = 约 **11.8 KB rodata**；可变数据需求约 **3.3–3.6 KB**（配置 32 B +
标注 1,056 B + 节假日 ≤416 B + 子集字模 ≤2,064 B，见 §3.4），一块 4 KiB 页即可，8 KiB 做成
双页 ping-pong 还能留余量。

### 2.2 固定 800×480 编译期布局（v1 建议直接沿用默认 mode 1 坐标）

沿用已验证逐像素一致的默认布局，只删 SSID 组件（id 27）；坐标/样式全部做编译期常量。
（原始值：`resources/ui-layout.json` id 1（L5）、id 2（L34）、id 3（L61）、id 24（L851）、
id 25（L880）、id 26（L909）、id 27（L938）、id 42–44（L1370/1396/1425））

| 区域 | 矩形 (x,y,w,h) | 字体 | 关键参数 |
|---|---|---|---|
| 标题 `{c2}{year}{f1}年{c0}{f0}{month}{f1}月` | 10,8,280,32 | HELVB18 / WQY12 | baseline 28；色 fg 黑/bg 白/accent 红 |
| 干支生肖（可选）` {stem}{branch}年 {c2}[{zodiac}]` | 230,8,360,16 | WQY9 | baseline 16 |
| 农历月日+周 `{lunar_month}{lunar_day} {c2}[{week}周]` | 230,24,360,16 | WQY9 | baseline 14 |
| 电压 `{voltage}V` | 610,8,178,24 | WQY9 | baseline 17；voltage_decimals=1 |
| 星期栏 | 10,44,780,32 | WQY12 | baseline_shift 1；weekday_bg=0（黑）/weekend_bg=2（红）；字白 |
| 月历网格 | 10,84,780,386 | HELVB18/WQY12/WQY9 | 见下表 28 个 style 参数 |
| 校时浮层框 | 145,190,510,100 | — | radius 5、border 1 |
| `SYNC TIME!` | 165,200,470,32 | WQY9 | baseline 24；红字 |
| 网址 | 165,245,470,30 | WQY9 | baseline 24；黑字 |

网格 style（默认值，来自 id 3 的 `style`）：`date_half=13, cell_y=3, today_radius=26,
today_y=-3, label_gap=3, grid_dot=1, grid_gap=5, grid_color=0, today_text=1(白),
weekend_color=2(红), festival_color=2(红), corner_pad=4, holiday_radius=10, holiday_pad=6,
holiday_text_x=31, holiday_text_y=3, holiday_circle_x=36, holiday_circle_y=-2,
holiday_baseline=-2, dot_pad=8, dot_y=7, dot_radius=3, dot_border=1, work_color=0,
rest_color=2, ascii_small=1, annotation_small_font=0, annotation_large_font=1`。
参数范围/默认值可查 `resources/ui-schema.json`（kind "3"）。

**编译期派生几何**（`GUI/calendar_grid.h:71-102` 公式，rect=(10,84,780,386)）：

| 月份行数 | cell_w | cell_h | 日期圆心 | 日期基线 | 副标题基线 | 今日盘 |
|---|---:|---:|---|---|---|---|
| 5 行 | 111 | 77 | (10+42+col·111, 112+row·77) | by+11 | by+38 | 圆心 `(bx+13, by+10)` r=26 |
| 6 行 | 111 | 64 | (10+42+col·111, 106+row·64) | by+11 | by+38 | 同上 |

- 星期栏列宽 111、余 3 px 归最后一列（`GUI/GUI.c:301-305,313`）。
- 休/班圆可上溢 12 px、副标题基线下探到 by+41，因此页裁剪窗口需覆盖 `cell_y−16 … cell_y+cell_h+48`
  （现状用 ±192，见 §4.6 可优化）。
- 标注：下方标签与副标题同位（替换）；角标右对齐于 `cell_x+cell_w−4`，基线 `cell_y+4+ascent`；
  红点 `(cell_x + (有休班?8:cell_w−8), cell_y+7)` r=3。

### 2.3 保留的可配置项（建议极小集）

| 项 | 存储 | 取值范围 | 说明 |
|---|---|---|---|
| 周起始日 `week_start` | 配置记录 1 B | 0–6 | 与现协议 `0x21`/`SET_MODE` 兼容；影响星期栏与列偏移 |
| 电压显示 `flags.bit0` | lite 配置 1 bit | 0/1 | 关闭后不画组件 26、不调 `EPD_ReadVoltage`（省一次 ADC） |
| 干支/生肖行 `flags.bit1` | 1 bit | 0/1 | 默认开 |
| 标注字模大小上限 `flags.bit2` | 1 bit | 小/大 | 影响子集字模容量（§3） |
| 节假日表 | 8 KiB 记录 | 单/多年 | 网页更新；无则用内置年表 |
| 全刷间隔/低电阈值 | 不保留（按 lite 固定） | — | 无周期全刷，只有跨日 |

不建议保留的“可配置项”：布局坐标/颜色/字体槽引用/组件显隐（固定版式已编译进固件）、
面板型号/引脚（板级固定）、全刷间隔（无周期刷新语义）。

### 2.4 lite 渲染架构（低风险复用现状）

**建议：不重写渲染器，把“外置资源”换成“编译期静态表”，其余 `ui_render.h`/`GUI.c` 绘制逻辑原样保留。**

1. `UIR2` → `GUI/ui_lite_layout.c`（生成文件）：
   - 复用 `tools/ui_resource_codec.py` 过滤 `modes & 1` 的组件（默认 10 个，删 SSID 后 9 个），
     生成 **`const uint8_t ui_lite_blob[N]`**（= 过滤后的 UIR2 wire 载荷，约 0.7–0.9 KB）
   - `ui_resources.c` 增加 `LITE_RODATA` 分支：`ui_resources_init()` 直接校验 blob magic/count 后
     **只解析一次或直接按偏移读**；`m_components` 改为 `const` 表（或保留 10×32=320 B RAM）。
     推荐生成 `const ui_component_t ui_lite_components[9]`（32 B 结构可直接常量初始化，小端=wire）。
2. `CAL1` → `GUI/calendar_lite_data.c`：`const uint8_t calendar_lite_blob[1436]`（去掉 ERS 32 B 头），
   `calendar_resources.c` 的 `LITE_RODATA` 分支从该数组读节表/数据，**Lunar.c 与 GUI.c 不改**。
3. `FPK1` → 直接用现有内置字模路径：`GUI/fonts.c:15,161,323`（`GUI_INCLUDE_INTERNAL_FONTS=1`
   时定义的 3 个 `const uint8_t[]`，共 9,534 B），`gui_set_font()` 走
   `GFX_setFont(gfx, u8g2_font_... )`（`GUI/GUI.c:78-90`），u8g2 直接读 rodata，无 SPI、无缓存。
4. 删除 `ui_render.h` 的 `UI_KIND_CLOCK`/`UI_KIND_TODO` 分支与 `clock_layout.h`/`clock_text.h`/
   `DrawClockFace`/`DrawTodo`（用 `#if !LITE_CALENDAR_ONLY` 或直接删）。
5. 生成器：新增 `tools/lite_calendar_gen.py`（读 `resources/ui-layout.json` + 复用
   `resource_pack.calendar_payload()`），输出上述两个 `.c`；host test 校验生成 blob 与
   `tools/resource_pack.py --ui/--calendar` 输出**逐字节一致**，防止网页/固件分叉。
6. 8 KiB 存储：新增 `EPD/storage/lite_store.c`（`sd_flash_page_erase/sd_flash_write` 封装，
   见 §3.4/§4.4），替代 `resource_store/font_store/persistent_record`。
7. 构建开关：`GUI_USE_EXTERNAL_FONTS=0`、`GUI_INCLUDE_INTERNAL_FONTS=1`、
   `GFX_FIXED_BWR_PANEL=1`、`GUI_FIXED_PANEL_WIDTH/HEIGHT=800/480`（默认 target 已是后两者，
   前两者由 `Makefile.nRF52_linux:229-230` 的 `?=` 控制，`Makefile:6` 主机测试已用内置字模）。

**Flash 预算要点（关键风险）**：当前 BIN 55,932 / 57,344，余 1,412 B。lite 要把
**9,534 B 字模 + 1,436 B 日历 + ~0.8 KB 布局表 ≈ 11.8 KB** 从外置 Flash 搬进 rodata，
即先要净腾出 ≥10.4 KB 代码空间才能“零余量”。粗估（基于
`output/work-20261104/size/report.md:144-148` 的源码行归属，**非 A/B 实测，标“估算”**）：

| 删除/替换项 | 源码行归属（上界） | 估算净省 |
|---|---:|---:|
| 外置资源栈：`resource_store.c` 2,522 + `font_store.c` 1,684 + `fm25q04b.c` 1,380 + `resource_protocol.c` 1,088 + `resource_transfer`/`persistent_record`/`resource_crc`/`epd_resources` ~1,270 | 7,944 | 5.5–7.0 KB |
| `ui_resources.c` 运行时布局引擎 2,436 → 静态表 ~200 | 2,436 | 1.8–2.2 KB |
| 待办：`todo_items.c` 1,918 + DrawTodo/协议/字体校验 ~1,500 | ~3,400 | 2.5–3.2 KB |
| 时钟：`DrawClockFace` 560 + clock_layout/text + `epd_clock_refresh` + partial policy ~1,050 | ~1,610 | 1.2–1.6 KB |
| `calendar_resources.c` 1,150 → rodata 访问器 ~250 | 1,150 | 0.7–0.9 KB |
| `EPD_service.c` 内资源/待办/时钟/配置回读分支 | 6,232 中 ~2,000 | 1.2–1.8 KB |
| 外置标注存储 → 内置存储 | ~1,128 → ~800 | 0.3–0.4 KB |
| **小计** | | **≈13.2–17.1 KB** |
| **新增**：内置 Flash 存储/配置/标注读写代码 ~0.8 KB + 子集字模回退 ~0.2 KB + lite 配置 ~0.1 KB | | **≈1.1 KB** |
| **净结果** | | **约 1.3–4.7 KB 富余（估算，必须实链接验证）** |

结论：**大概率能放下，但余量只有 1–5 KB 量级**；若实链接超出，按序启用回退杠杆：
① 缩减 WQY9 的 ASCII/冷门字形（WQY9 4,315 B 中 ~94 个 ASCII 字形可裁约 0.6–0.9 KB，需先删 SSID 并限制标注 ASCII）；
② 删干支/生肖行（CAL1 干支/生肖名 136 B + 少量文本）；
③ 删 RLE（约 0.15 KB）与 CLEAR/配置回读命令（0.2–0.4 KB）；
④ 精简 `UI_TEXT_BYTES=256`（RAM 不是 Flash）。
（外置字体模式下的 `GUI_INCLUDE_INTERNAL_FONTS=0` 直接切到 1 即可，`fonts.c` 已支持，无需新代码。）

---

## 3. 农历/节假日数据方案对比 + 标注文字方案 + 具体格式

### 3.1 方案对比：农历/节气数据放哪

| 维度 | A. 内置算法+压缩年表（编译 rodata） | B. 网页上传年表进 8 KiB 内置 Flash |
|---|---|---|
| 数据体积 | 2025–2027 全量 CAL1 payload **1,436 B**；扩到 2025–2029 为 **1,458 B**（+22 B）；扩到 2025–2030 需补 2030 年 3 B 节气位+4+4 B 农历表 → **~1,469 B** | 同样 1.4–1.5 KB，但占用 8 KiB；且需保留 ERS/CRC/写事务约 0.1–0.2 KB 代码 |
| 代码量 | `calendar_resources.c` 校验简化 → ~200–300 B 访问器；`Lunar.c` 不改（1,446 B 行归属保留） | 需保留外置资源式读/校验/写 Flash/CRC 路径 → 1.5–2.5 KB 代码（或重写精简版 ~1 KB） |
| 更新方式 | **随 OTA 固件更新**（DFU 已有，8 KiB 保留区跨 OTA 保留） | 网页下发，无 OTA；但需完整资源协议子集 + 网页 UI |
| 失效风险 | 无（编译期校验 + host test 逐字节对齐） | 擦写中断/掉电 → 需 CRC+双页；无自动回滚（旧包可能丢） |
| 年份越界 | 需重新发固件才能扩年 | 真·可扩展（但网页需提供数据，目前网页可编辑年表） |
| 8 KiB 占用 | 0 | 1.4–1.5 KB（单槽；双页时 2×） |
| 与“省电/简单”目标 | **最优** | 中等 |
| 使用体验 | 设备买了 3 年后农历可能开始复用 2025 数据（错误但不崩） | 可每年网页刷新 |

**推荐 A（内置压缩年表）+ 一个例外：节假日表（holiday_year）走 B。**

理由：
1. 农历/节气是**可预测、低增长**数据（每年 3 B 节气位 + 8 B 农历表），1.4 KB 放 rodata 完全可接受；
   算法式 lunar（天文算法）会引入 1–2 KB 代码 + 精度/时区争议，不划算。
2. 节假日（调休）是**每年国务院公告**，不可预测；内置 1 年 + 网页更新一个 ≤400 B 小记录，
   既避免每年 OTA，又只占 8 KiB 很小一块，且不与标注/字模争空间。
3. 仓库现有数据（`tools/dist`）覆盖 2024–2029/2030，lite 首发年份范围建议 **2025–2029**
   （payload ≈1,458 B，够 5 年）；2030 起需更新数据源发 OTA（可在 `tools/dist` 补表后一行命令再生成）。

内置年表容量公式（当前 CAL1 格式，`years = year_max-year_min+1`、`H = holidays 条数`）：
`payload = 272(头+16×16 B 节表) + 1,034(名字/节日/特殊名，不含 holidays) + 2H(holidays 节)`
`        + 4(years+2)(lunar_month_days) + 4(years+2)(solar_new_year) + 3(years+1)(jieqi_year_bits)`
`        = 1,306 + 2H + 8(years+2) + 3(years+1)`
校验：years=3、H=39 → 1,306+78+40+12 = **1,436 B**（= 实测默认 payload ✓）。
- 2025–2027（years=3）：**1,436 B**（实测）。
- 2025–2029（years=5）：1,306+78+56+18 = **1,458 B**（+22 B）。
- 2025–2035（years=11）：1,306+78+104+36 = **1,524 B**（+88 B）。
  即年份每加 1 年只 +11 B（两表 8 B + 节气 3 B），**加 10 年也只多 110 B**，非常便宜。
  （若同时把 holidays 扩成 3 年、每年 39 条：2H 从 78→234，即再 +156 B。）

### 3.2 方案对比：标注文字（自定义字模）

| 维度 | A. 仅内置默认字模 | B. 网页生成子集字模存 8 KiB |
|---|---|---|
| 可用字符 | 内置 **132 汉字 + ~94 ASCII**（WQY9）/132 汉字+20 数字（WQY12），即 `fonts.h:27-42` 列表 | 任意 BMP 汉字（网页字体栅格化） |
| 数据成本 | 0（已在 9.5 KB 基础字模内） | 字模记录 16 B + u8g2 字模 blob：WQY12 几何 ~35 B/字 → 2,048 B 约 **56 个新字**；两字号各一份 ~59 B/字 → **~33 个新字** |
| 代码成本 | 0（现有 `DrawResourceGrid` 路径） | 混排回退 ~40 行/≈150–250 B 代码 + 网页生成/同步链路（网页侧已有 `font_builder.js:writeFont/mergeFonts` 可复用） |
| 缺字行为 | 网页编辑期拦截（需把内置字符集表放进网页）；设备端兜底画占位方框（`u8g2_draw_placeholder()` `GUI/u8g2_font.c:98-124`） | 同上；子集无该字 → 回退内置 → 再缺 → 占位框 |
| 更新方式 | 无 | BLE 小记录写入 8 KiB（新命令或 `0x24` 扩展），掉电安全需 CRC/双页 |
| 8 KiB 占用 | 0 | ≤2,064 B（记录 16 + blob ≤2,048） |
| v1 建议 | **采用** | **v1.1 可选**（待产品确认“标注是否允许生僻字”） |

**推荐**：v1.0 先走 A（零成本、零风险，配合网页字符集校验 + 设备占位框兜底）；
v1.1 若确需自定义字，按 B 实施，容量上限：**≤56 个新字（单字号）/≤33 个新字（双字号）**，
超限时网页拒绝保存并提示。

**混排回退实现（B 用）**：`GFX_setFont()`/`GFX_hasGlyph()`/`GFX_drawGlyph()` 已具备
（`GUI/Adafruit_GFX.h:182-206`）；按 UTF-8 码点逐字选字体（子集槽 → 内置槽 → 占位），
每个标签 ≤9 字节 ≤3 汉字，循环开销可忽略。

### 3.3 具体数据格式（可直接实现）

#### (a) lite 日历资料 rodata（由 CAL1 原样生成）

```c
/* 生成文件 GUI/calendar_lite_data.c；字节布局与 CAL1 完全一致（去掉外层 ERS 32 B 头）。
 * 生成命令：tools/resource_pack.py --calendar ... 后剥头；或 tools/lite_calendar_gen.py。 */
const uint8_t calendar_lite_blob[1436] = { 'C','A','L','1', 1,0, 16,0, /* year_min */ ... };
/* 访问器与现状同语义（Lunar.c / GUI.c 不改）：
 *   calendar_resource_u32(CAL_RES_SOLAR_NEW_YEAR, index, &v)
 *   calendar_resource_text(CAL_RES_DATE_NAMES, index, buf, cap)
 *   calendar_resource_festival(CAL_RES_SOLAR_FESTIVALS, mon, day, buf, cap)
 *   calendar_resource_holiday(year, mon, day, &work)   // lite：内置表 → 8 KiB 覆盖表
 */
typedef struct { uint32_t offset; uint16_t item_size; uint16_t count; } cal_ro_section_t;
#define CAL_RO_HEADER_SIZE 272U   /* 16 + 16*16，与 CAL1 一致 */
```
校验：编译期由生成器保证；运行时只做 `magic/ver/16 节/长度` 一次检查（约 20 行）。

#### (b) lite 固定布局表（由 UIR2 过滤生成）

```c
/* 与 GUI/ui_resources.h:47-56 的 wire 结构完全一致（小端、32 B），可直接 const 初始化。 */
typedef struct {                    /* 偏移（字节） */
    uint8_t  modes, id, kind, flags;              /* 0..3  */
    uint8_t  font_primary, font_secondary, font_tertiary, align; /* 4..7 */
    int16_t  x, y, w, h, value0, value1;          /* 8..19 */
    uint8_t  foreground, background, accent, reserved; /* 20..23 */
    uint16_t params_offset;                        /* 24..25 */
    uint8_t  params_count, text_count;             /* 26..27 */
    uint16_t text_offset, text_length;             /* 28..31 */
} ui_component_t;                                  /* 静态断言 32 B：ui_resources.h:56 */
extern const ui_component_t ui_lite_components[9]; /* 只含 modes&1，删 SSID 后 9 条 */
extern const int16_t ui_lite_params[];             /* 42 个 i16/组件、schema 顺序 */
extern const char    ui_lite_text[];               /* NUL 结尾模板流 */
```

#### (c) 标注 blob（沿用 ANNO v1，web 0x24/0xA2 兼容）

```c
#define ANNO_MAGIC 0x4F4E4E41UL /* 'ANNO' 小端 */
typedef struct {                       /* 16 B 头 */
    uint32_t magic;                    /* 'ANNO' */
    uint8_t  version;                  /* 1 */
    uint8_t  record_size;              /* 16 */
    uint16_t count;                    /* 0..64 */
    uint8_t  reserved[8];              /* 必须 0（拒绝字模表混入） */
} anno_header_t;
typedef struct {                       /* 16 B 记录，按 key=year<<16|mon<<8|day 升序 */
    uint16_t year;                     /* 2000..4095（设备当前只渲染当月） */
    uint8_t  month;                    /* 1..12 */
    uint8_t  day;                      /* 1..31 */
    uint8_t  flags;                    /* bit0=present；bit1..2 字号 0/1/2；
                                          bit3..4 颜色 0 黑/1 白/2 红；bit5=1 右上角/0 日期下 */
    uint8_t  label_len;                /* 0..9（UTF-8 字节） */
    char     label[9];                 /* 无 NUL 要求；补 0 */
    uint8_t  reserved;                 /* 0 */
} anno_record_t;
#define ANNO_MAX_BYTES (16U + 64U * 16U) /* = 1,040 B */
```

#### (d) 节假日更新记录（放 8 KiB）

```c
#define HOL_MAGIC 0x314C4F48UL /* 'HOL1' */
typedef struct {                       /* 16 B 记录头（REC1 同构） */
    uint32_t magic;                    /* 'HOL1' */
    uint16_t schema;                   /* 1 */
    uint16_t header_size;              /* 16 */
    uint16_t length;                   /* 负载字节数 */
    uint16_t flags;                    /* 0 */
    uint32_t data_crc;                 /* CRC32(payload) */
} hol_record_t;
/* payload：
 *   u8  block_count;  u8 reserved;  u16 total_entries;
 *   重复 block_count 次：u16 year; u16 count; u16 entries[count];
 * entries 编码与 CAL1 第 15 节相同：((work?1:0)<<12) | (mon<<8) | day。
 * 容量上限：1 年 39~60 条 = 4+4+120 = 128 B；3 年 ≤ 384 B；记录 ≤ 400 B。
 */
uint16_t lite_holiday_lookup(uint16_t year, uint8_t mon, uint8_t day, bool *work);
```
缺省行为：8 KiB 无该记录或 CRC 失败 → 用内置 CAL1 holidays 节（默认 2026 年 39 条）。

#### (e) 可选子集字模记录（v1.1，放 8 KiB）

```c
#define ANF_MAGIC 0x31464E41UL /* 'ANF1' */
typedef struct { uint32_t magic; uint16_t schema; uint16_t header_size;
                 uint16_t length; uint16_t flags; uint32_t data_crc; } anf_record_t; /* 16 B */
/* payload：
 *   u8 font_count (1..2);
 *   重复 font_count 次：u8 slot (0=WQY9 几何,1=WQY12 几何); u16 blob_len;
 *   随后紧跟对应 u8g2 字模 blob（与 FPK1 槽内格式相同，23 B 头 + ASCII 表 + unicode 表 + 字形记录）。
 * 构建：网页 font_builder.js 的 writeFont(original=内置槽 23B 头, records=仅缺字, slot)；
 *       客户端仅在该字缺失时上传；固件混排回退渲染。
 * 容量：blob ≤ 2,048 B；单字号 ~56 字、双字号 ~33 字（WQY12 记录均值 35.1 B、WQY9 24.4 B，实测）。
 */
```

#### (f) 8 KiB 内置保留区快照（给 storage-budget 的容量需求）

```c
/* 建议：8 KiB = 2 × 4,096 B 页，A/B ping-pong；每次保存整页重写（其余记录从旧页回拷重组，
 * 用 256 B RAM 暂存块分块 sd_flash_write，无需 4 KB RAM 缓冲）。
 * 单页布局（最大约 3,600 B，余 ~0.5 KB）：
 *   32 B 页头 | CFG 记录(32) | ANNO 记录(1,056) | HOL 记录(≤416) | ANF 记录(≤2,064)
 */
#define LTS_MAGIC  0x3253544CUL /* 'LTS2' */
typedef struct {                    /* 32 B 页头 */
    uint32_t magic;                 /* 'LTS2' */
    uint16_t schema;                /* 1 */
    uint16_t header_size;           /* 32 */
    uint32_t generation;            /* 单调递增，用于 A/B 选新 */
    uint32_t payload_crc;           /* 页内各记录拼接 CRC32（含记录头） */
    uint32_t total_length;          /* 页内记录总字节数 */
    uint32_t reserved[2];           /* 0 */
} lite_page_header_t;               /* 最后写 magic/commit，先失效旧页 */
typedef struct {                    /* 16 B 记录头，同 REC1 */
    uint32_t magic;                 /* 'CFG1'/'ANO1'/'HOL1'/'ANF1' */
    uint16_t schema; uint16_t header_size;
    uint16_t length; uint16_t flags;
    uint32_t data_crc;
} lite_record_header_t;
/* lite 配置 16 B（协议兼容 epd_config_t 14 B + 2 B lite 选项） */
typedef struct {
    uint8_t mosi_pin, sclk_pin, cs_pin, dc_pin, rst_pin, busy_pin, bs_pin, model_id;
    uint8_t wakeup_pin, led_pin, en_pin, display_mode, week_start, full_refresh_minutes;
    uint8_t lite_flags;   /* bit0 电压显示；bit1 干支行；bit2 标注大字模；其余 0 */
    uint8_t reserved;     /* 0 */
} lite_config_t;          /* 16 B；前 14 B 与 0x90/0x93/0xA9 线上格式一致 */
```

**容量需求（对 storage-budget）**：日历侧最小需要
`32(页头)+32(CFG)+1,056(ANNO)+416(HOL)+2,064(ANF) = 3,600 B < 4,096 B`；
建议 **A/B 双页 8 KiB 全部给“用户可变数据”**，不要与 OTA 临时区混用；
若最终只保留单页，则 ANF 上限需降到 2,048 以内并接受掉电丢最后一次写入（不推荐）。

### 3.4 容量上限汇总

| 数据 | 上限 | 字节 | 依据 |
|---|---|---:|---|
| 内置字模（3 槽） | 固定 | **9,534** | 4,315+4,830+389（`html/resources/fonts/`、FPK1 json） |
| 日历资料 rodata（2025–2029） | 固定 | ≈1,458 | CAL1 实测 1,436（2025–2027）+ 22 |
| lite 布局表 | 9 组件 | ≈0.7–0.9 KB | UIR2 2,541 B/46 组件 → mode1 10 组件按比例 |
| 配置记录 | 1 条 | 32 B（16+16） | 本文件 §3.3(f) |
| 标注 | ≤64 条，标签 ≤9 B | 1,040 B + 16 | `calendar_annotations.h:20-28` |
| 节假日覆盖表 | 1–3 年，每年 ≤60 条 | ≤400 B | 本文件 §3.3(d) |
| 子集字模 | ≤2,048 B | 单字号 ~56 字 / 双字号 ~33 字 | u8g2 记录实测均值 24.4/35.1 B |

---

## 4. 仅全刷的日历页刷新触发与路径

### 4.1 刷新触发矩阵（lite）

| 触发源 | 现状行为 | lite 建议 | 去抖/说明 |
|---|---|---|---|
| 上电 / 复位 | `main.c:1096-1106` `ble_epd_on_timer(force=true)` → 渲染并全刷 | **保留**；若持久化 `display_mode==PICTURE` 则**不刷新**（图片自保持，见 4.6） | 冷启动约 1 次全刷 |
| 跨日（00:00） | `EPD_service.c:905-927` 天桶变化 → `force_full` → 全刷 | **保留**；tick 可降到 1 次/分或 RTC 精确到 00:00:05（见 8 风险） | 同一天只刷一次（`last_full_clear/86400`） |
| BLE 校时改变日期 | `cmd_set_time` → `ble_epd_on_timer(force=true)`；限频 10 s（`epd_service_cmd.c:246-281`） | **保留，但加“渲染日期”比对**：日期未变则跳过全刷（省电）；时区/时间变化仅在显示电压/无变化时不必刷 | 10 s 限频 + 日期比对 |
| 模式切换（图片→日历/日历→图片） | `cmd_set_mode`（`epd_service_cmd.c:386-424`）置 `force_full_refresh` 并立即刷新 | **保留**；lite 只接受 mode 0/1 | 切模式必须全刷（残影） |
| 标注保存/清除/回读完成 | `epd_refresh_annotations()` 强制全刷（`epd_service_cmd.c:311-324`） | **保留**；合并多次保存为一次刷新（≥2 s 合并窗口） | 写 Flash 成功后再刷 |
| 配置变更（周起始/电压显示/节假日） | `cmd_set_config` 强制全刷；`SET_WEEK_START` 只写配置**不立即刷**（`:293-301`） | **统一立即全刷**（含 week_start）；节假日更新后同样 | 同上合并窗口 |
| 重连/断连 | 断连后释放 GPIO、面板睡眠（`EPD_service.c:371-410`）；重连不自动重刷 | 保留；重连不刷（内容未变） | — |
| 传图中/图片模式 | `epd_clock_refresh_must_yield` 让出（`epd_refresh_policy.h:53-58`） | 保留 | 传图优先级最高 |
| 全刷失败（BUSY 超时等） | 置 `force_full_refresh` + 退避 1/5/15/30 s 重试（`epd_service_display.c:26-67,416-426`） | 保留 | 每次失败整帧重画，无残影累积 |
| 低电量 | ≤2.80 V 暂停周期刷新；<2.70 V 最后一帧后关机 | 保留 | `epd_battery_policy.h` |

### 4.2 全刷路径（lite 时序）

```
[tick/命令] → epd_display_request(ts) → display_queue(合并) → epd_gui_update()      epd_service_display.c:249
  ├─ 电压读取/电量守卫（可选电压 token）
  ├─ epd_perform_full_refresh()
  │    ├─ drv->init()        UC8179_Init：RST 10ms×3 + BUSY≤1000ms + PWR/TRES/PSR/VDCS/CDI  (:208-215)
  │    ├─ DrawGUI(data, drv->write_image)
  │    │    └─ 69 页 ×（black 700B/red 700B）→ UC8179_Write_Image()
  │    │        每页：PTIN → PTL(x,y,xe,ye) → DTM1 7×100B → DTM2 7×100B → PTOUT   (:343-372)
  │    └─ drv->refresh()     UC8179_Refresh：ConfigureFull → PON → DRF → 100ms → BUSY≤30s → POF (:186-206)
  ├─ 成功：last_full_clear=ts、force_full_refresh=false、retry_reset()
  └─ 失败：force_full_refresh=true、invalidate 时钟状态、退避重试
→ [仅当断连/低电/模式要求] 面板 DSLP sleep                                     UC8179.c:428-432
```

- 全刷耗时：面板刷新注释给 **约 3–5 s**（`EPD/driver/UC8179.c:486-487`，**未在真机实测记录**）；
  init 复位 30 ms + BUSY 最长 1 s；绘制阶段估算 0.3–0.8 s（含 69 次页回调 + SPI 写 96,000 B @8 MHz
  ≈ 96 ms 总线 + 文本解码）。总 4–6 s/次（**估算**）。
- 绘制失败不提交：`GUI_RenderValid()` 为 false 时不 `refresh`（`epd_service_display.c:182-186`），
  面板保持上一帧（全刷 RAM 已部分写入，但下次全刷会完整重写两平面，因此不会残留半帧）。
- 无局刷后的整页合成要求：
  1) 所有显示元素必须在**同一帧**内完成（不能依赖 OLD 缓冲）；
  2) 页裁剪必须覆盖元素溢出（圆/字上溢、角标、红点），否则换页后元素被漏画；
  3) 不允许跨页可变状态（`GFX_nextPage` 会清页）；文字宽度测量必须每页重新做（现状即如此）；
  4) 任一页失败即整帧失败（不能提交部分页）。

### 4.3 去抖与失败重试

- 请求合并：`epd_display_queue_request()` 单槽覆盖（只保留最新时间戳），
  `scheduled/processing` 防止重入（`EPD/service/epd_display_queue.h:9-68`）→ 天然去抖。
- 刷新级去重：日历按“天桶”（`epd_refresh_policy.c:30-39`）；建议 lite 再加
  **最小全刷间隔 ≥60 s**（防网页连续改配置/标注导致多次 3–5 s 刷新）。
- 失败退避：1/5/15/30 s（`epd_service_display.c:36-43`），成功或显式请求清零。
- 看门狗：刷新全程 `app_feed_wdt()`（`epd_service_display.c:174,191,204,291,417,477`），
  `EPD_WaitBusy` 内部 500 ms 喂一次（`EPD/hal/EPD_driver.c:380-424`）。
- 失败不可恢复场景：面板 BUSY 卡死 → 驱动置 `m_panel_busy_error`，服务层在下次刷新前
  `epd_service_busy_error_clear()`；连续失败只重试不放弃（离线设备）。
- 8 KiB 写失败：标注保存失败 → 不刷新、保留上一帧 + 上报失败（`calendar_annotations_store.c:156-182`）。

### 4.4 BWR 3 色数据组织与 UC8179 RAM 写顺序

- **数据组织**：两平面各 `800×480/8 = 48,000 B`（`EPD/driver/UC8179.c:248-259` 注释、`EPD/service/EPD_service.h:67`）。
  - DTM1（黑平面）：`0=黑, 1=白`；
  - DTM2（红平面）：`0=红, 1=无红`（BWR）；
  - GFX 3 色模式：动笔前先把两平面置 1（白），再按颜色清对应平面的位
    （`GUI/Adafruit_GFX.c:560-572`；绘字/线走 `draw_hv_line→drawPixel`）。
  - 平面互斥由网页侧保证（红像素必须黑白平面写白，`html/js/dithering.js:386-396`）。
- **RAM 写顺序（全刷）**：`init` 只配置寄存器；`write_image` 逐页 `PTIN→PTL→DTM1 窗口→DTM2 窗口→PTOUT`；
  最后 `refresh` 用 OTP LUT 走 PON→DRF→POF。逐页窗口地址 8 像素对齐（`GFX_setWindow` 会补齐，
  `GUI/Adafruit_GFX.c:379-384`；驱动再校验 x%8、w%8，`UC8179.c:94-101`）。
- **图片流式写顺序**：网页按层（`bw` 先、`red` 后）从块 0 顺序发；`cfg` 高半字节 `0x0`=该层首块
  （发 DTM1/DTM2 命令选平面）、`0xF`=后续块；低半字节 `0xF`=黑白层、`0x0`=红层
  （`EPD/driver/UC8179.c:390-401`、`html/js/ble_transfer.js:269-279`、`docs/ble-protocol.md:233`）。
  即面板 RAM 写指针由芯片顺序自增，无需 MCU 侧帧缓冲。
- **校验/可靠性**：每块 CRC16-CCITT（poly 0x8408、初值 0xFFFF，
  `EPD/service/epd_service_transfer.c:41-50`、`html/js/ble_transfer.js:82-91`）；块 ACK `0xA0`、
  状态 `0xA1`；顺序流空洞/重传从块 0（`EPD/service/epd_cmd_policy.h:45-104`）。
- RLE：每块自包含，`repeat 0x80|(count-3)`（3–130）+1 B value；`literal count-1`（1–128）+原文；
  解压输出上限 236 B（`EPD/service/epd_rle.h:5-20`、`epd_rle.c:5-35`、`html/js/rle.js:5-12`）。
  网页只在本块压缩更小时置 total bit15（`html/js/ble_transfer.js:454-464`）。
- 备选写法（不进 v1）：整帧顺序写（像 `UC8179_Clear()` 的 `EPD_FillRAM` DTM1/DTM2 全 48,000 B，
  `UC8179.c:247-259`）可省每页 PTIN/PTL/PTOUT 命令。若 lite 想要更快/更稳，可做“两遍绘制”：
  第一遍只画黑平面、顺序写 DTM1；第二遍只画红平面、顺序写 DTM2（绘制 CPU ×2，但命令开销↓，
  且避开 PTIN 在某些上电上下文的已知不稳问题——该问题只在“空 Flash 上电”提示屏注释中记录，
  日历/图片全刷用 PTIN 路径已在 55,932 B 版本使用）。**需实测再决定**（未验证）。

### 4.5 整页 RAM 需求 vs 预算（结论：不需要减缓冲、不需要整页帧）

- lite 日历全刷的 RAM 需求：`s_gfx_buffer 1,400 B`（保持）+ `m_gui_gfx ~672 B` + 标注镜像 1,040 B
  + 8 KiB 存储暂存 256–512 B + 配置/状态 ~64 B + CMSIS/驱动/BLE 既有 ~5 KB → **估算静态 RAM 5.5–6.5 KB**，
  加 2,048 B 栈后对 15,656 B 预算余 **≥6.5 KB**（现状 9,452 B，删除 UIR2 2,048、资源/时钟/待办
  1,800+、字体缓存可裁剪 ~450）。
- **不需要减少 `s_gfx_buffer`**：1,400 B 已足够 7 行/页；页数 69 也可接受。
- 若想提速（可选）：把 `s_gfx_buffer` 增到 2,000 B → 10 行/页、48 页（PTIN 命令 69→48），
  RAM +600 B；或 2,800 B → 14 行/页、35 页，RAM +1,400 B。**默认不建议**（RAM 虽够但无实测收益，
  且 `GFX_PAGE_BUFFER_SIZE` 改动需重跑金图/网页逐像素测试）。参考
  `docs/flash-ram-optimization-20261104.md:190-191`（1400→800 的负向建议同理反向评估）。
- 图片模式完全不需要 MCU 帧缓冲（直接 BLE→面板 RAM），与日历全刷不会同时占用。

### 4.6 面板自保持 / 上电与「图片不可恢复」策略（配合 §5.6）

- 电子纸断电自保持；UC8179 DSLP 后显示内容保留（`UC8179.c:404-432` 注释）。
- 现状上电：`main.c:1096-1106` 总是 `ble_epd_on_timer(force=true)`；但 `epd_refresh_schedule()`
  对 `MODE_PICTURE` 直接返回不刷新（`epd_refresh_policy.c:24-28`），因此**图片模式下上电保留原图**
  （MCU 无像素可重画，必须靠面板自保持）。
- lite 策略建议：
  1) 持久化 `display_mode`；上电若为 PICTURE → **不刷屏、不进日历**，直接进入省电等待；
  2) 网页/说明显示「最近图片只存在屏幕上，不可从设备恢复；重新发送或切日历会覆盖」；
  3) 任何日历全刷/清屏都会覆盖图片；切回图片必须由网页重新传图；
  4) 网页侧 `localStorage.canvasState` 保存画布（`html/js/paint.js:197-222`），掉电/切模式后可原图重发；
     存储配额不足时提示「浏览器缓存空间不足，请及时保存图片」（`:218-221`）。
- 返回日历模式：网页 `0x22 SET_MODE(1)`（或 `0x20 SET_TIME` 带 mode）→
  `cmd_set_mode` → `force_full_refresh` → 主循环全刷日历（`epd_service_cmd.c:386-424`、
  `epd_service_display.c:135-227`）。图片后 `epd->epd==NULL`（面板睡眠）→ 先 `epd_get_model` +
  `drv->init()` 再画（`epd_service_display.c:295-302`）。

---

## 5. 传图链路现状 + lite 取舍

### 5.1 现状流程（数据流图）

```
网页 canvas → processImageData(imageData,'threeColor')       html/js/dithering.js:321-416
   → processedData = [黑白平面 48,000B][红平面 48,000B]（每层单独发）
   → 选择 UC8179 驱动(id 07) 时 ditherMode=threeColor          html/js/main.js:761-783,857-881
   → BleTransfer.sendImageWithResume(plane,'bw'|'red')          html/js/ble_transfer.js:382
        ├─ chunkSize = MTU-8 = 236 B；totalBlocks=ceil(48000/236)=204
        ├─ RESET_TRANSFER 0x32(session) → 等待 100 ms
        └─ 每块：WRITE_BLOCK 0x30 [block_id:u16][total|RLEbit15][cfg][payload][crc16]
              ├─ 可选 RLE（仅压缩更小时）
              ├─ 每 20 块（可配 1..100）用 withResponse 做 GATT fence
              ├─ 块间不等 ACK（write without response 提速）
              └─ 最后：BATCH_DELAY 150 ms → QUERY_STATUS 0x31（2 s 超时）
                      缺失/未完成 → 整层从块 0 重试（最多 3 轮）        ble_transfer.js:427-508
   → 两层都成功 → 网页发 REFRESH 0x03（等 0xAB 确认，超时 90 s）  html/js/main.js:900-926
   → 固件 cmd_display：epd_enter_picture_mode()（若时钟模式要 init）+ drv->refresh()   epd_service_cmd.c:203-234
   → 网页再发 SLEEP 0x04 → cmd_sleep：面板 DSLP + force_full；        html/js/main.js:927-932
   → BLE 断开 → epd_connection_process 释放 GPIO；广播 120 s 超时 → 图片模式 SYSTEMOFF   main.c:597-617
```

固件侧收块在 **SoftDevice 事件中断**：`cmd_write_block` 校验 8 B 头和 CRC16 → 顺序流检查/去重 →
可选 RLE 解压到静态 `s_rle_out[236]` → `drv->write_ram(cfg,data,len)` 写面板 RAM →
回 `0xA0`（`EPD/service/epd_service_transfer.c:118-242`；RLE 缓冲 `:25`）。
首块若面板未初始化/时钟模式：仅登记 `picture_entry_pending` 并回 `RESTART(0x03)`，由主循环做
`epd_prepare_picture_mode()`（`EPD_service.c:272-311`、`epd_service_cmd.c:77-101`）。

### 5.2 现状参数汇总

| 参数 | 值 | 出处 |
|---|---|---|
| ATT MTU | 最大 **247**（`NRF_SDH_BLE_GATT_MAX_MTU_SIZE`） | `SDK/17.1.0_ddde560/sdk_config.h:10081-10083`；`main.c:923` |
| 可用数据长度 | `MTU-3 = 244` | `EPD/service/EPD_service.h:62`、`main.c:768` |
| 单块 payload | **236 B**（`MTU-8`） | `EPD/service/epd_rle.h:19`、`html/js/ble_transfer.js:410` |
| 块数上限 | **512/层** | `EPD/service/EPD_service.h:67`、`epd_cmd_policy.h:55,72-75` |
| 每层块数 | 48,000/236 = **204**（236×203=47,908，余 92 B → 204） | 计算 |
| 每张图块数 | **408**（两层） | 计算 |
| CRC | CRC16-CCITT，poly 0x8408、init 0xFFFF | `epd_service_transfer.c:41-50`、`ble_transfer.js:82-91` |
| RLE 缓冲 | 236 B 静态 | `epd_service_transfer.c:25`、`epd_rle.h:19` |
| 重试 | 网页 3 轮整层；每轮前 RESET_TRANSFER | `ble_transfer.js:16,427-434` |
| fence | 默认每 20 块一次 withResponse（可配 1–100） | `ble_transfer.js:17-18,346-351,466-468` |
| 状态查询 | `0x31` → `0xA1`（2 s 超时） | `ble_transfer.js:180-217`、`epd_service_transfer.c:101-116,244-248` |
| 传输超时（固件侧） | 30 s 无活动清空传输上下文 | `EPD/service/EPD_service.c:90,392-398` |
| 连接间隔 | 7.5–15 ms | `main.c:81-83` |
| 面板刷新 | 全刷 3–5 s 注释；BUSY 超时 30 s；PON 1 s | `UC8179.c:186-206,486-487` |
| 数据落盘 | **否**，直接写面板 RAM | `docs/ble-protocol.md:30`、`ble_transfer.js:1-12` |
| 断点续传 | 不支持跨连接；仅“整层从块 0 重传”（函数名 `sendImageWithResume` 是历史名） | `docs/ble-protocol.md:209`、`ble_transfer.js:1-7` |

### 5.3 lite 保持 / 简化点

| 项 | 建议 | 说明 |
|---|---|---|
| 0x30/0x31/0x32 + CRC16/块 ACK/状态查询 | **保持** | 网页无需改，可靠性已验证；代码约 1.5 KB（transfer service） |
| 块大小 236 / 204 块/层 | **保持** | 与 MTU 247 绑定；不改网页 |
| RLE | **保持（推荐）** | 236 B RAM + ~150 B 代码；稀疏线稿图省 airtime。若空间告急可第一刀砍 |
| 整层重传 | **保持** | 续传需位图 + Flash（图片不落盘）→ 无意义 |
| 0x03 REFRESH / 0x04 SLEEP / 0xAB 确认 | **保持** | 图片完成→全刷→睡眠→网页收尾的全部依赖 |
| 0x01 INIT + 0xA6（MTU/能力） | **保持** | 传图前提 + 能力协商（`mtu=244 rle=1`） |
| 0x02 CLEAR | **保持（可选）** | 网页“清屏”按钮；100 行左右代码 |
| 0x20 SET_TIME / 0x21 SET_WEEK_START / 0x22 SET_MODE / 0x23 SYNC_TIME_SILENT | **保持** | 日历时间/周起始/模式必需 |
| 0x24 标注写 + 0xA2 回读 | **保持** | 标注功能 |
| 0x90/0x93/0xA9 配置整包/回读 + 0x99 CFG_ERASE | **保持（精简请求集）** | 网页迁移/备份与出厂恢复；字段数减少后代码略降 |
| 0x00 SET_PINS / 多型号 INIT 选择 | **删除** | 板级固定引脚/型号；网页隐藏该页 |
| 0x26 外置资源协议（RESOURCE/BEGIN/DATA/COMMIT/LEAVE/ERASE/能力） | **删除** | lite 无外置资源；省 ~2 KB 代码 + 752 B RAM |
| 0x91 SYS_RESET / 0x92 SYS_SLEEP | **保持** | 网页运维命令 |
| 首次/极简错误处理 | 保持状态机（RESTART/CRC/INVALID），不新增续传 | — |

### 5.4 耗时与功耗估算（假设/估算，需真机测量）

| 阶段 | 估算 | 依据/假设 |
|---|---|---|
| BLE 传图（96,000 B 数据 + 408 块头） | **2–6 s** | 244 B/ATT 包 @1M PHY；fence 408/20≈21 次往返/两轮；假设有效 20–50 KB/s（受连接间隔 7.5–15 ms 与 SoftDevice 队列影响） |
| 面板全刷（图片） | 3–5 s | `UC8179.c:486-487` 注释；未实测 |
| 传图+刷新总时长 | **6–12 s** | 上两项 + 150 ms 结算 + 2 s 状态查询余量 |
| 功耗（传图） | 约 25–35 mAs（假设平均 5–7 mA） | nRF52811 1M PHY TX/RX 4.6 mA（数据手册，未在报告内核实）；fence/连接开销 |
| 功耗（面板刷新） | 约 30–100 mAs（假设 10–20 mA×3–5 s） | 面板电流未在仓库给出 → **假设**，需实测 |
| 单张图片总电荷 | ≈0.02–0.04 mAh | 上述相加；相对一次日历全刷同量级 |
| 日历全刷 | 面板 3–5 s + 绘制 0.3–0.8 s，≈0.02–0.05 mAh | 无时钟模式后每天仅 1 次 + 变更时 |

（电池容量未在仓库定义，以上只给 mAs/mAh，供 Lead 与 fw-trim-power 的功耗模型合并。）

### 5.5 传图完成 → 全刷 → 图片模式 → 休眠 → 返回日历（lite 保持现状）

序列与状态：
1. 第 1 层首块可能收到 `0xA0 status=3`（面板未初始化/时钟模式）→ 网页从块 0 重传；
   主循环 `epd_picture_entry_process()` 完成 `init` 后提交 `MODE_PICTURE`（`EPD_service.c:272-311`）。
2. 两层 408 块全部 ACK + 状态查询 `received==total` → `TRANSFER_ACTIVE` 保持。
3. `0x03 REFRESH` → `cmd_display()`：`epd_enter_picture_mode()`（若时钟模式先 init）→ `drv->refresh()`
   → `transfer_active=false` → 回 `0xAB`（token/result/command）（`epd_service_cmd.c:203-234`）。
4. 网页 `0x04 SLEEP` → `cmd_sleep()`：面板 DSLP、`epd=NULL`、`force_full_refresh=true`
   （`epd_service_cmd.c:236-244`）；`EPD_RSP` 后网页收尾。
5. BLE 断开 → `epd_connection_process()` 释放 GPIO/睡眠面板（`EPD_service.c:371-410`）；
   广播 120 s 超时（`BLE_ADV_EVT_IDLE`）且配置了唤醒脚 → 图片模式 **SYSTEMOFF**（`main.c:597-617`）；
   未配唤醒脚 → 继续广播。
6. 唤醒（按键 GPIO PORT 中断）→ 设备复位 → 读配置 `display_mode==PICTURE` → 调度器**不刷新**
   （`epd_refresh_policy.c:24-28`）→ 屏幕保留图片；网页重连后可重新传图或 `SET_MODE(1)` 回日历。

注意：图片模式有记录 `force_full_refresh=true`，但 `epd_refresh_schedule` 对 MODE_PICTURE 直接返回，
所以不会误刷成日历；从图片模式切日历由 `SET_MODE` 触发全刷（§4.6）。

---

## 6. 图片内容来源（网页侧）

### 6.1 现有产线保留建议

| 能力 | 现状 | lite 建议 |
|---|---|---|
| dithering 算法 | Floyd-Steinberg / Atkinson / Stucki / Jarvis / Bayer / none（`html/js/dithering.js:217-238`）；三色调色板最近色 + 红优先互斥（`:375-416`） | **全保留**（纯网页，0 固件成本） |
| 颜色模式 | threeColor（2 平面，唯一实际发送）；fourColor/sixColor 网页明确拒绝发送（`html/js/main.js:753-760`） | **仅保留 threeColor**；删/隐藏 BW 单平面发送路径（见 6.2） |
| 画布尺寸 | 20+ 种 `canvasSize`，按驱动 `data-size` 自动切换；7.5" UC8179 = 800×480（`html/index.html:162-185`） | 固定 800×480（隐藏其它尺寸或仅保留 7.5） |
| 旋转 | 画布旋转 90/270 与 `rotationQuarterTurns` 发送前自动旋回驱动方向（`html/js/main.js:794-827`） | **保留**（用户原图可能是竖图；固件不感知旋转） |
| 裁剪 | `crop.js` 裁剪模式 + 取消/恢复（`html/js/crop.js:39-111`、`main.js:743-747`） | **保留** |
| 绘图/涂鸦 | `paint.js`：画笔/橡皮/填充/文字/线条/取色、撤销重做、待办叠加、图像调整（`html/js/paint.js`） | **保留**（纯网页） |
| 图像调整 | 亮度/对比度/阈值/反色等（`dithering.js:28-35,321-416`） | 保留 |
| 抖动质量回归 | `tests/test_review_bwr_dither.cjs`（红优先互斥、最近色分类） | 保留 |

### 6.2 BWR 双平面 vs BW 单平面

- 面板/驱动是固定 BWR：`epd_uc8179_750_Partial_bwr`（`EPD/driver/UC8179.c:497-503`，`color=EPD_COLOR_BWR`）。
- 网页默认对驱动 07 强制 `threeColor`（`html/js/main.js:updateDitcherOptions`，`html/index.html:80`），
  实际发送 **2 层**（黑白平面 + 红平面）。
- `blackWhiteColor` 分支只发 `bw` 一层（`html/js/main.js:869-875`），红平面 DTM2 不会被重写 →
  上一帧红像素可能残留（驱动只在收到 DTM2 命令时改写红平面）。**lite 建议：只支持 threeColor**，
  避免 BW 单平面路径；若产品确需 BW，必须同时发送“全 1 红平面”层（+48,000 B 流量）或进入图片模式前
  主动 `EPD_FillRAM(DTM2,0xFF)`（增加 ~96,000 B SPI 时间，不推荐）。

### 6.3 尺寸/旋转

- 固件按面板 800×480 原生方向写：`UC8179_Write_Image()` 校验 x%8==0、x+w≤800、y+h≤480
  （`EPD/driver/UC8179.c:343-352`）。网页若画布是 480×800（旋转匹配）会先旋转回 800×480 再发送
  （`html/js/main.js:794-827`）。lite 保持“只接 800×480 原生方向像素流”的契约，网页侧继续负责旋转。

### 6.4 原图保存 / “图片不可恢复”提示

- 网页把画布（baseDataURL PNG + 文字/线条/标注/待办调整）存 `localStorage.canvasState`
  （`html/js/paint.js:197-222`）；配额不足时提示保存（`:218-221`）。刷新/重启浏览器可恢复。
- 设备侧**不保存图片**：图片只在面板 RAM/物理显示上；一旦被下一次全刷覆盖或面板损坏，MCU 无法恢复。
- lite 建议文案策略：
  1) 传图成功后网页告知「图片仅显示在屏幕上，设备无法回读；界面改动会覆盖它」；
  2) 图片模式休眠/唤醒后如仍未重传，网页显示「屏幕上是上次图片，重新发送可更新；切换到日历会覆盖」；
  3) 设备不提供图片回读命令（保持现状，不实现 0xA2 类图片回读）。

---

## 7. 测试策略

### 7.1 保留（现有，已接入 `tests/run_host_tests.sh`）

| 测试 | 覆盖点（lite 相关） |
|---|---|
| `tests/test_gui_render.c`（含 `_fixed` 变体） | 整帧金图哈希（mode1–3 × 黑白/三色，`main()` 里 `hash()` 对比）、日历边界、标注点/休班/农历像素保留、IO 失败不提交帧、分页裁剪；lite 可裁成 mode1 only 并把期望哈希改为“lite 布局”金图 |
| `tests/test_ui_render.py` + `tests/ui_render_cases.cjs` | 真实 C 分页渲染器 vs 网页逐像素一致（25 场景 × 普通/固定屏）；lite 改成“生成静态表 vs 网页过滤后资源”逐像素一致 |
| `tests/test_calendar_grid.c` | 网格行列/坐标/周末/跨月边界（纯头文件算法，lite 不改） |
| `tests/test_calendar_resources.c` | CAL1 解析/边界/年份范围/节日/节假日查询（lite 用 rodata 分支跑同一用例） |
| `tests/test_calendar_annotations.c` + `_web.cjs` | ANNO v1 排序/校验/分片 RX/0xA2 回读格式 |
| `tests/test_lunar.c` | `Lunar.c` 天文/干支/节气/时间换算（数据源换 rodata 后保持） |
| `tests/test_u8g2_*`（bounds/placeholder/external_cache）、`test_wqy_ascii.c`、`test_external_font_text.c` | 字模解码、缺字占位、ASCII、内嵌字模；lite 保留且可新增“内置字模直读”路径用例 |
| `tests/test_rle.c` + `test_rle.cjs` + `test_rle_transfer.cjs` | RLE 编解码逐字节 / 传输块级 RLE 语义 |
| `tests/test_ble_lifecycle.cjs`、`test_legacy_ble_transfer.cjs`、`test_legacy_web_compatibility.cjs` | 连接/传图/ACK/断连/能力协商回归（lite 协议子集需同步） |
| `tests/test_image_workspace.cjs`、`test_paint_tools.cjs`、`test_paint_schedule.cjs`、`test_review_bwr_dither.cjs` | 画布/裁剪/绘制/三色抖动互斥（网页侧不改） |
| `tests/test_font_builder.cjs`、`test_font_sources.cjs`（若 v1.1 子集字模） | 子集字模生成/合并 |
| `tests/uc8179_command_sequence_test.c` / `test_review_*` | 驱动命令序列、资源/时钟回归（lite 删减后保留适用项） |

### 7.2 修改

1. **金图基线替换**：lite 固定布局生成后，用 `GENERATE_GUI_GOLDEN` 重出金图（仅 mode1 三色），
   并保留一份「旧默认布局金图」做视觉差异审阅（预期差异仅在删除元素处）。
2. **像素一致性用例过滤**：`ui_render_cases.cjs` 的 25 场景只保留 `modes&1`，网页侧输入改为
   “lite 过滤后的 UIR2/CAL1/字模”；`test_ui_render.py` 的 C 源改为 lite 表 + 内置字模。
3. **资源包测试**：`test_resource_pack.py`/`test_resource_builder.cjs` 仍验证原始 CAL1/UIR2/FPK1
   生成器输出；新增断言「lite 生成 blob == `resource_pack.py` 输出剥离 ERS 头」。
4. **删除/降级**：`test_resource_store.c`、`test_font_store.c`、`test_fm25q04b_read.c`、
   `test_resource_erase*.c*`、`test_storage.c` 的外置 Flash 部分、`test_clock_*`、`test_todo_*`
   在 lite 构建中不再适用（保留在完整固件分支或标记 skip）。
5. **构建配置**：`tests/test_build_config_parity.py` 更新 `GUI_USE_EXTERNAL_FONTS=0/
   GUI_INCLUDE_INTERNAL_FONTS=1` 与 lite 源文件清单的 GNU/Keil 一致性。

### 7.3 新增

1. `tests/test_lite_layout.c`：静态布局表逐组件字段/参数范围/文本模板合法性；与生成器对照。
2. `tests/test_lite_store.c`（host + mock sd_flash）：8 KiB 快照 A/B 选择、CRC、掉电中断后回退、
   记录上限（64 标注 / 60 节假日 / 2 KB 字模）、页满拒绝。
3. `tests/test_lite_calendar_render.c`：固定月份集（2 月跨闰年/5 行/6 行/节气当天/节日/周末/今天/
   标注下·角·点/休班/低电电压/未校时浮层）逐像素金图。
4. `tests/test_lite_refresh_policy.c`：跨日触发一次、同日重复 SET_TIME 不刷、模式切换必刷、
   失败退避、传图让出、低电暂停。
5. `tests/test_lite_font_fallback.c`（v1.1）：子集字模混排/缺字占位/CRC 失败回退内置。
6. 网页端：`tests/test_lite_web_contract.cjs`——lite 固件能力位（无 0x26/时钟/待办/其它屏型）下，
   网页隐藏不支持入口、传图仍走 threeColor 双平面、`mtu rle=1` 能力协商、图片“不可恢复”提示。
7. 真机测试清单（环境无硬件，**未验证**）：全刷耗时/电流（`[EPD]:init/draw/refresh=ms` 日志 + 电流表）、
   8 KiB 掉电中断恢复、图片模式唤醒→重传→刷新、连续 100 次标注保存擦写寿命、栈高水位。

---

## 8. 风险与待确认项

### 8.1 风险（按严重度）

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | **Flash 放不下**：+11.8 KB rodata − 代码裁剪（估算 13–17 KB）后余量仅 0–5 KB | 无法出 lite 镜像 | 实链接验证；按 §2.4 回退杠杆（裁 WQY9 ASCII、删干支行、删 RLE/命令） |
| R2 | 8 KiB 内置 Flash 写入需 **sd_flash_write/sd_flash_page_erase**（SD 使能时禁止直接 NVMC），且擦除/编程是异步完成（SOC 事件） | 写错状态机 → 卡死/数据损坏 | 用 SD API + 事件回调；A/B 页 + CRC + 最后写 commit；掉电丢一次写可接受 |
| R3 | 内置 Flash 页 4 KiB 擦除耗时/功耗与寿命（nRF52 页 4 KiB；单页擦写寿命通常 10k 次——数据手册值，**未在仓库内核实**） | 频繁保存缩短寿命；擦除期间 CPU 停 | 合并保存窗口（≥2 s）、A/B 轮换、单日写入次数上限 |
| R4 | lite 删外置资源后，网页仍可能访问「设备资源/字库/布局」页 | 误操作/报错 | 协议-web 队友：能力位/固件版本门槛隐藏；lite 对 0x26 回 `RS_NOT_FOUND` |
| R5 | 年份越界（>2029/2030）后农历静默复用 2025 数据 | 日历显示错误且无提示 | 内置范围至少到 2029；网页/固件版本说明；到期 OTA 补表（成本 11 B/年） |
| R6 | 图片 BW 单平面残留红平面 | 图片错色 | lite 只开放 threeColor（§6.2） |
| R7 | 图片模式掉电/唤醒后不可恢复 | 用户困惑 | 网页提示 + canvasState 重发（§6.4）；文档写清 |
| R8 | 无时钟模式但保留 1 Hz tick | 省电目标打折（每秒唤醒） | fw-trim-power 协调：tick 降至 1/min 或 RTC 定到 00:00:05；`timestamp()` 按 RTC 差值计算（`main.c:170-207`），降频不损失走时精度 |
| R9 | 全刷期间 3–5 s 无法响应/写块被拒 | 网页超时/重试 | 保留 0xAB 确认（网页等 90 s）；刷新前清 `is_refreshing` 语义已有 |
| R10 | 标注/配置写失败导致内容丢失（无自动回滚） | 用户数据丢一次写 | 保留旧页校验失败回退；网页保存 ACK 语义（0xA8）保留 |
| R11 | 删除 UIR2 运行时后，网页布局编辑器仍可改布局但设备不生效 | 功能预期不符 | 产品上明确 lite 布局固定；UIR2 生成器只作为编译期输入 |
| R12 | 渲染元素溢出页裁剪窗口（±192 保守值可调，但缩太紧会漏画） | 像素缺失 | 采用金图逐像素回归；先保留现状 ±192（安全），优化另开 |

### 8.2 待确认（需 Lead/产品决策）

1. 设备名/SSID 是否显示？（影响组件、`sd_ble_gap_device_name_get` 代码、WQY9 ASCII 覆盖）
2. 干支/生肖、ISO 周是否保留？（顶部两行信息取舍）
3. 标注是否允许内置字符集以外的字（决定 8 KiB 是否需 ≤2 KB 子集字模 + 网页生成链）？
4. 节假日：内置 1 年 + 网页更新（推荐）还是内置多年 + OTA？需要覆盖到哪一年？
5. 日历内置年份范围：2025–2029（仓库现有数据充足）是否满足产品寿命？
6. RLE 传图保留否？CLEAR(0x02)、配置回读(0x93)、CFG_ERASE(0x99) 保留否？
7. 图片模式唤醒后策略：保持图片（推荐）还是自动回日历（会覆盖图片）？
8. 是否接受“图片不可恢复”的产品说明文案？
9. 8 KiB 最终分配：需要 storage-budget 确认 A/B 双页方案与日历侧 3.6 KB 单页需求
   （若 UI 团队还要存别的可变数据，需重新分配或缩 ANF 上限）。
10. 1 Hz tick 降频方案与跨日刷新精度（00:00 后最多延迟多久可接受）。
11. 全刷耗时/面板电流/8 KiB 掉电行为需真机实测（本环境无硬件，均标未验证）。
12. 图片画布是否保留其它尺寸/旋转入口（网页 UI 是否只留 800×480）。

---

## 9. 供 Lead 综合的关键结论（≤15 条）

1. **基线**：BIN 55,932 / 57,344（余 1,412 B）；静态 RAM 9,452 B + 栈 2,048 = 11,500 / 15,656（余 4,156 B）；
   `s_gfx_buffer` 1,400 B，三色 7 行/页、整屏 69 页，**MCU 从不持有 48/96 KB 整帧**。
2. **现状日历页 = 10 个 UIR2 组件**（标题/星期栏/网格/干支/农历行/电压/SSID/校时浮层）+ CAL1（1,436 B）+ FPK1（9,590 B，
   三基础字模 4,315+4,830+389 = **9,534 B**）+ ANNO（16+64×16 = **1,040 B**）；全部经外置 Flash 读取。
3. **lite 数据体积**：字模 9,534 + 日历资料 1,436（2025–2027；2025–2029 ≈1,458）+ lite 布局表 ~0.8 KB
   ≈ **11.8 KB rodata**，必须靠删待办/时钟/外置资源栈/UIR2 运行时（估算净省 13–17 KB）换空间；
   **预计余量 1–5 KB，需实链接验证**（R1）。
4. **推荐 lite 渲染架构**：UIR2 过滤生成 `const ui_component_t[9]` + CAL1 原样生成 `const uint8_t blob[1436]`
   + 内置 3 字模，`ui_render.h`/`GUI.c` 绘制路径与 Lunar.c 不动 → 复用现有金图/逐像素测试，风险最低。
5. **农历数据决策：内置压缩年表（A）**；节假日单独走 8 KiB 网页可更新小记录（≤400 B；
   1 年 39–60 条 = 128 B）。年份范围建议 **2025–2029**，每多 1 年只 +11 B（两表 8 B + 节气 3 B）。
6. **标注格式保持 ANNO v1**（头 16 B + 记录 16 B ≤64 条，标签 ≤9 UTF-8 字节）；可变数据 1,040 B 进 8 KiB。
7. **标注文字 v1.0 仅内置字模**（132 汉字 + ~94 ASCII；缺字画占位框）；v1.1 可选子集字模记录
   ≤2,048 B（REC1 16 B 头 + u8g2 blob），单字号 ~56 字 / 双字号 ~33 字（WQY12 记录均值 35.1 B、WQY9 24.4 B）。
8. **8 KiB 存储需求（对 storage-budget）**：页头 32 + 配置 32 + 标注 1,056 + 节假日 ≤416 + 子集字模 ≤2,064
   = **3,600 B < 4 KiB**；建议 **2×4 KiB A/B ping-pong**；写入必须用 `sd_flash_page_erase/sd_flash_write`，
   否则 SD 使能下非法；保存合并窗口 ≥2 s 控寿命（10k 擦写/页）。
9. **仅全刷触发**：上电（图片模式除外）、跨日 00:00、SET_TIME 日期变化、模式切换、标注/配置变更；
   同日去重（天桶）+ 建议最小全刷间隔 ≥60 s；失败 1/5/15/30 s 退避；传图/图片模式让出。
10. **BWR 组织**：DTM1 黑（0 黑/1 白）、DTM2 红（0 红/1 无红），每平面 48,000 B；日历逐页
    `PTIN→PTL→DTM1 7×100B→DTM2 7×100B→PTOUT`（69 组），最后 PON→DRF→POF（3–5 s）；无局刷、
    无 OLD 缓冲、无跨页状态。
11. **传图链路保持现状**：0x30 块 236 B/层 204 块/图 408 块、CRC16-CCITT、块 ACK 0xA0/状态 0xA1/
    整层从块 0 重传、可选 RLE（236 B 缓冲）、0x03 REFRESH→0x04 SLEEP→广播超时 SYSTEMOFF；
    **不落盘、不支持续传**。lite 可删 0x26 资源协议（省 ~2 KB + 752 B RAM）与 SET_PINS/多型号。
12. **图片内容来源**：保留网页 dithering（6 算法）/crop/paint/旋转；固件只接受 **threeColor 双平面**
    （BW 单平面会残留旧红平面，v1 禁）；尺寸固定 800×480；网页 `localStorage.canvasState` 保留原图，
    设备不保存、不可回读，需在 UI 明示“图片不可恢复”。
13. **RAM 不是 lite 的瓶颈**：删 UIR2 组件 2,048、资源/时钟/待办静态约 1,800 B 后估算静态 RAM
    5.5–6.5 KB（余 ≥6.5 KB）；1,400 B 页缓冲保持，不必减少分页；可选加大到 2,000 B（48 页）但无实测收益。
14. **测试**：保留金图/网页逐像素/RLE/字模/标注/网格/农历用例；新增 lite 布局表、8 KiB 存储 A/B 掉电、
    lite 刷新策略、子集字模回退、lite 网页契约；金图需按新固定布局重出。
15. **待产品确认**：SSID/干支显示、标注是否支持生僻字、节假日更新方式与年份范围、tick 降频、
    图片唤醒后策略、8 KiB 最终分配；所有性能/电流/掉电结论需真机验证（本环境无硬件）。
