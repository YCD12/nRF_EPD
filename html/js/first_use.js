/* Shared, opt-in walkthrough. Only navigation controls are activated here.
 * Bluetooth prompts, writes and confirmations remain with the page and user. */
(() => {
  'use strict';
  const find = selector => document.querySelector(selector);
  const trigger = find('#guideOpen');
  if (!trigger) return;
  const dfu = !!find('#dfuWorkbench');
  const badge = find('#connectionBadge');
  const connected = () => ['connected', 'busy'].includes(badge?.dataset.state);
  const available = id => !window.deviceWorkspaceAvailable || window.deviceWorkspaceAvailable(id);
  const resourceState = () => window.ExternalResourceInstaller?.guideState?.() || { state: 'unread' };
  const connect = ['#connectbutton', '连接墨水屏', '打开蓝牙，点「连接设备」，选择 NRF_EPD_ 开头的设备。若提示版本过低，备份后选「升级设备」。'];
  const profile = ['.header-device-info', '确认固件版本和设备类型', '查看顶部信息。0x21 起可用新版控制台。Full 需检查外置资源，Lite 可直接使用内置日历。'];
  const calendar = [
    ['#weekStart', '设置每周起始日', '例如选周一。先确认手机或电脑的时间和时区正确。'],
    ['#calendarmodebutton', '显示日历并校时', '点「日历模式」并确认。等屏幕刷新后核对月份、今天的日期和星期。']
  ];
  const resources = [
    ['#externalResourceRefresh', '先读取分区', '点「读取分区」，等待设备返回结果。「本地包已就绪」仅表示浏览器已准备文件。'],
    ['#externalResourceStatus', '判断是否需要安装', '未安装或未提交时继续安装。分区有效且显示正常可跳到日历。读取失败请重连再读，不要清空 Flash。'],
    ['#resourceGenerateDefault', '准备七个资源包', '首次打开会自动生成。已有七个包就继续；需要恢复默认值时，先导出编辑工程，再点「生成默认资源」。'],
    ['label:has(#resourceMigrationImport)', '可选 · 恢复旧配置和日期标注', '仅空白设备需要。已有 EPD-MIG1 备份就点「导入迁移备份」，没有请直接下一步。待办另行导入。'],
    ['#resourceGenerate', '重新生成并载入', '导入备份或修改过内容后点此按钮。等提示已载入 7 个包；有缺字或格式错误时，先修正再生成。'],
    ['#externalResourceInstall', '发送资源到设备', '确认型号及备份后点「发送资源到设备」。保持供电，等待校验。不要强制重写或清空 Flash。'],
    ['#externalResourceRecoveryStatus', '等待提交并应用', '检查各项是否已提交。失败时保留本页，重连原设备后点「重试未完成资源」。成功后可能自动断开。'],
    ['#connectbutton', '确认设备恢复连接', '已连接就直接下一步。若自动断开，等屏幕刷新后再连接同一台设备。'],
    ['#externalResourceRefresh', '重新读取分区', '再次点「读取分区」。看到分区表有效后，下一步检查各模块。'],
    ['#deviceResourceVersions', '核对设备校验结果', '检查设备返回的「已校验」。标准布局有 9 个分区、7 个资源包。若有缺失，返回发送页检查。']
  ];
  const photoEnd = [
    ['#downloadPreviewButton', '预览成品', '确认画面方向和文字，点「下载预览」可先在本机留底。'],
    ['#sendimgbutton', '发送并等待刷屏', '连接设备后点「发送图片」。屏幕会被替换，请等「图片刷新完成」再操作。']
  ];
  const topics = {
    start: ['连接与首次显示', [connect, profile, ...resources, ...calendar]],
    upgrade: ['旧版升级到 0x21', [
      ['.header-device-info', '准备升级包和备份', '记下设备名、屏型、颜色、Full 或 Lite，备份原数据。准备对应签名 OTA ZIP，低电量时先换电池。'],
      ['#openDfuPageButton', '进入固件升级', '点高亮的「固件升级」，教程会在升级页继续。已连接时网页会先断开设备。']
    ]],
    flash: ['Full 外置 Flash 恢复', [connect, ...resources, ...calendar], 'externalResources'],
    backup: ['备份与迁移', [
      ['.annotation-management-actions', '备份配置和标注', '点「导出迁移备份」并检查下载的 JSON。若旧版没有此功能，先记录设置和重要日期。'],
      ['#todoCalendarRead', '读取设备待办', '本地草稿有改动先导出，再读取原设备清单，确认内容无误。'],
      ['#todoCalendarExport', '导出待办', '点「导出备份」。升级后在此导入，检查清单并保存到设备。'],
      ['#externalResourceReadback', '回读 Full 资源', '有有效分区时点「回读资源」，等待 CRC 校验通过。空白设备不能回读已删除的数据。'],
      ['#externalResourceSave', '保存资源 ZIP', '点「保存到本地」。恢复时解压后选「选择资源目录」，不要把资源 ZIP 放入 DFU 页。']
    ]],
    calendar: ['日历与节假日', [
      ...calendar,
      ['#chinaHolidayYear', '选择休班表年度', '连接后只读检查更新。填入要显示的年份，点「仅获取预览」核对日期。'],
      ['#chinaHolidaySync', '同步休班表', '需要更新时点「获取并同步到设备」。只能保留一个年度，新表会替换原表。'],
      ['#calendarStartYear', '选择农历和节气年份', '检查起止年份，或导入完整的自定义历法 JSON。'],
      ['#syncCalendarData', '写入历法', '点「同步农历与节气」，等待网页确认后回日历检查。']
    ]],
    date: ['日期标注', [
      ['.annotation-device-actions', '保留原有标注', '有旧记录时先点「从设备读取」。读取前保留未保存的草稿。'],
      ['#calendarAnnotationDate', '选日期和短标签', '例如选生日，输入“生日”。留空只显示圆点；右上角仅一个字，会占用休／班位置。'],
      ['#calendarAnnotationSubmit', '添加标注', '选择位置、字号和颜色，再点「添加标注」。同一天只保留一条。'],
      ['.annotation-device-actions', '写入设备', '核对列表，点「保存到设备」。编辑或删除标注后也要重新保存。']
    ], 'calendarWorkspace'],
    photo: ['图片与裁剪', [
      ['#imageDropZone', '选择或拖入图片', '选择 PNG、JPG、BMP 或 WebP，也可以直接粘贴图片。'],
      ['#screenOrientation', '按实物选择方向', '核对原生尺寸。竖放时看屏幕原上边朝左还是朝右。'],
      ['#imageFit', '选择取景范围', '完整显示保留全图，铺满裁剪可拖动取景。用滚轮或双指缩放，完成后确认裁剪。'],
      ['#ditherMode', '调整颜色与抖动', '黑白屏选双色，三色屏可选黑白红。文字先试无抖动，照片可调对比度。'],
      ...photoEnd
    ], 'imageWorkspace'],
    paint: ['画笔与文字', [
      ['#brush-mode', '在画布绘制', '点「画笔」选择粗细与颜色，拖动绘制。点橡皮擦可擦除，弯箭头可撤销或重做。'],
      ['#text-mode', '添加文字', '点「文字」，在画布下输入内容并设置字体、字号和行距。'],
      ['#canvas', '放置文字', '点「添加文字」后在画布上点一下，拖动定位。点选已有文字可继续编辑。'],
      ...photoEnd
    ], 'imageWorkspace'],
    schedule: ['制作课程表', [
      ['#schedule-mode', '打开课程表工具', '点「课程表」，向下找到课程表设置。'],
      ['#create-schedule-btn', '生成课表', '填天数与节数，点「生成 / 更新课表」。也可以用「填入示例」试做。'],
      ['#canvas', '填入课程', '点单元格输入课程并保存。批量填写时，每行一节课，每列一天，用 Tab 分隔。'],
      ['#schedule-fit-btn', '适配画布', '点击适配画布，或展开「位置与缩放」微调。'],
      ...photoEnd
    ], 'imageWorkspace'],
    todo: ['定时待办', [
      ['#todoCalendarRead', '先读取设备待办', '需要保留原清单时，先备份本地草稿再读取设备。'],
      ['#todoCalendarText', '填写事项', '输入内容，勾选常驻，或设置触发与截止时间，至少间隔 1 分钟。'],
      ['#todoCalendarSubmit', '加入清单', '点「添加事项」。可在显示设置里调整提前时间和过期保留时间。'],
      ['#todoCalendarLayout', '检查屏幕预览', '选布局和字号，用模拟时间看显示效果。Lite 使用全屏待办。'],
      ['#todoCalendarSave', '保存到设备', '核对清单后点「保存到设备」。草稿不会自动写到墨水屏。'],
      ['#todoCalendarActivate', '启用待办', '等保存成功再启用所选布局。校时后，断开蓝牙仍会按时显示。']
    ], 'todoWorkspace'],
    modes: ['时钟与显示模式', [connect,
      ['#clockmodebutton', '显示时钟和日历', '确认本机时间正确，点「时钟+日历」并确认。等刷新完成后核对时间。'],
      ['.mode-actions', '切换显示内容', '点「日历模式」切回月历。切换到待办前先保存清单。仅选择设备支持的模式。']
    ]],
    power: ['广播与省电', [connect,
      ['#liteBroadcastSettings', '选择蓝牙发现方式', '连接后选择常驻或定时广播。定时模式可设每天 08:00–08:15。'],
      ['#saveBroadcastButton', '保存广播设置', '等回读成功再断开。关闭广播后，需重新上电并在 120 秒内连接和校时。'],
      ['#liteIdleSettings', '设置空闲断开', '选择一直连接或自定义秒数，再点「保存连接设置」。']
    ]],
    led: ['RGB 指示灯', [connect,
      ['.rgb-palette', '选择颜色', '连接支持 RGB 的设备，点预设色。支持调光时也可调亮度并应用颜色。'],
      ['#rgbInterval', '试用灯效', '设置间隔，再点闪烁或七彩循环，请保持网页在前台。'],
      ['#rgbTimeout', '设置自动关灯', '选择时长，或点「关灯」立即熄灭。蓝牙断开也会关灯。']
    ]],
    editor: ['Full 布局与字体', [
      ['label:has(#resourceProjectImport)', '保留原工程', '编辑前先导出完整工程。需要恢复时导入保存的工程 JSON。'],
      ['#resourceLayoutSource', '编辑布局', '按需调整布局与样式，保留 JSON 结构。选取下方布局后点「预览布局」。'],
      ['#resourceFontDrop', '选择字体', '可以导入 TTF / OTF。通常选「仅补充缺字」保留已有字形。'],
      ['#resourceExtraText', '检查字模', '输入缺失字符，点「检查字体并预览点阵」。有错误先更换字体。'],
      ['#resourceGenerate', '重新生成并载入', '检查生成结果，下载全部资源 ZIP 留底，再到发送页更新。']
    ], 'externalResources']
  };
  const upgrade = [
    ['#dfuSelfCheckButton', '检查环境与供电', '先点「环境自检」。屏幕靠近电脑或手机，保持充足电量，关闭其他蓝牙连接。'],
    ['#dfuPackageFile', '选择签名 OTA 包', '选原始 *-ota.zip，不解压。7.5 寸区分 Full / Lite，4.2 寸 SSD1619 区分黑白 / 三色。资源 ZIP 不能升级。'],
    ['#dfuPrecheck', '核对包内型号和版本', '预检通过后核对型号。DFU 计数与网页版本可能不同，不能低于设备原计数。选错请重新选包。'],
    ['#dfuSwitchModeButton', '第一次选普通墨水屏', '点「选择墨水屏并切换」，选原来的 NRF_EPD_… 并核对电量。0x20 可能不报型号，务必核对实物。'],
    ['#dfuStartButton', '第二次选升级设备', '重启后点「选择升级设备」。只选网页本次显示的 EPD-DFU-…，不要选其他设备。'],
    ['#dfuStatus', '等待设备确认写入', '保持本页在前台，不要断电、刷新或更换包。到 100% 后仍要等待设备确认并重启。'],
    ['#dfuVerifyButton', '确认升级后的版本', '临时名称升级后点「重连并读取版本」。DfuTarg 方式请直接返回主界面，连接实物核对版本。'],
    ['#dfuBackButton', '返回控制台完成初始化', '等升级结束再点「返回主界面」。重新连接，核对型号与版本。Full 还要检查外置资源。']
  ];
  const dfuTopics = {
    upgrade: ['固件升级全流程', upgrade],
    recovery: ['DfuTarg 兼容升级', [
      upgrade[0], upgrade[1], upgrade[2],
      ['#dfuCompatSwitchButton', '旧设备切换失败', '仅设置临时名称反复失败时使用兼容切换。已经在升级模式就直接下一步。'],
      ['#dfuManualPickButton', '查找 DfuTarg', '附近只能有目标设备处于升级模式。核对实物、固件包和电量再确认。已绑定临时名时只能选该名称。'],
      upgrade[5], upgrade[6], upgrade[7]
    ]],
    retry: ['中断续传与排查', [
      ['#dfuStatus', '先看当前状态', '写入中不要断电或离开。确认传输已停止，再根据页面提示操作。'],
      ['#dfuStartButton', '重连原设备', '保留原页面和同一 ZIP。显示「继续写入原设备」时点它，按已确认的位置续传。'],
      ['#dfuAbandonSessionButton', '已恢复普通广播？', '仅当原设备已退出升级模式且传输停止，才放弃会话，重新选普通设备。'],
      ['#exportLogButton', '导出日志', '版本拒绝或签名错误请保存日志，联系维护者核对升级计数和签名。改文件名无效。']
    ]]
  };
  const catalog = dfu ? dfuTopics : topics;
  const menu = document.createElement('dialog');
  menu.className = 'guide-menu';
  menu.setAttribute('aria-labelledby', 'guideTitle');
  menu.innerHTML = `<form method="dialog"><h2 id="guideTitle">首次使用教程</h2>
    <button type="submit" aria-label="关闭目录">×</button></form>
    <p>选择任务，跟着橙色标记操作。教程不会替你写入设备。</p>
    <div class="guide-list"></div>`;
  const panel = document.createElement('aside');
  panel.className = 'guide-panel';
  panel.hidden = true;
  panel.setAttribute('aria-label', '操作引导');
  panel.innerHTML = `<div class="guide-copy" aria-live="polite" aria-atomic="true">
      <small></small><strong></strong><p></p></div>
    <div class="guide-actions">
      <button type="button" data-action="menu">目录</button>
      <button type="button" data-action="locate">定位</button>
      <button type="button" data-action="back">上一步</button>
      <button type="button" data-action="next" class="primary">下一步</button>
    </div>
    <button type="button" data-action="close" aria-label="退出教程" title="退出教程">×</button>
    <progress aria-label="教程进度"></progress>`;
  const pointer = document.createElement('span');
  pointer.className = 'guide-pointer';
  pointer.hidden = true;
  pointer.setAttribute('aria-hidden', 'true');
  document.body.append(menu, panel, pointer);

  let topic, steps, index, target;
  let connectionError, calendarAccepted, lastRead, skipResources, refreshTimer, completedInstalls;
  const setup = () => topic === 'start' || topic === 'flash';
  let revision = 0;
  const action = name => panel.querySelector('[data-action="' + name + '"]');
  const help = panel.querySelector('p');
  const progress = panel.querySelector('progress');
  const root = document.documentElement;
  const key = 'epd.firstUse.next';
  function openMenu() {
    const list = menu.querySelector('.guide-list');
    list.replaceChildren();
    for (const [id, [title, , workspace]] of Object.entries(catalog)) {
      if (workspace && !available(workspace)) continue;
      if (connected() && id === 'led' && find('#rgbLedControls').hidden) continue;
      if (connected() && id === 'power' && find('#liteBroadcastSettings').hidden && find('#liteIdleSettings').hidden) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = title;
      button.dataset.topic = id;
      button.addEventListener('click', () => {
        menu.close();
        start(id);
      });
      list.append(button);
    }
    menu.showModal();
  }

  function clearTarget() {
    target?.classList.remove('guide-target');
    target = null;
    pointer.hidden = true;
  }

  function movePointer() {
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const viewport = target.closest('#workspaceViewport');
    const min = Math.max(0, viewport?.getBoundingClientRect().top || 0);
    const max = Math.min(panel.getBoundingClientRect().top, viewport?.getBoundingClientRect().bottom ?? innerHeight);
    pointer.hidden = !rect.width || rect.top < min || rect.top >= max - 10;
    pointer.style.left = Math.max(4, Math.min(innerWidth - 26, rect.left + rect.width / 2 - 10)) + 'px';
    pointer.style.top = Math.max(min, rect.top - 23) + 'px';
  }

  function reserveSpace() {
    if (panel.hidden) return;
    root.style.setProperty('--guide-height', (panel.offsetHeight + 22) + 'px');
    movePointer();
  }

  const sizeObserver = new ResizeObserver(reserveSpace);
  function close() {
    clearTimeout(refreshTimer);
    revision++;
    clearTarget();
    topic = null;
    panel.hidden = true;
    root.classList.remove('guiding');
    root.style.removeProperty('--guide-height');
    sizeObserver.disconnect();
    window.removeEventListener('scroll', movePointer, true);
    window.removeEventListener('resize', movePointer);
    trigger.focus({preventScroll: true});
  }

  function start(id) {
    clearTimeout(refreshTimer);
    connectionError = '';
    calendarAccepted = lastRead = null;
    skipResources = false;
    completedInstalls = resourceState().completedInstalls || 0;
    topic = id;
    steps = catalog[id][1].slice();
    if (id === 'backup' && !available('externalResources')) steps = steps.slice(0, 3);
    if (id === 'power' && connected()) filterPowerSteps();
    panel.hidden = false;
    root.classList.add('guiding');
    sizeObserver.observe(panel);
    window.addEventListener('scroll', movePointer, true);
    window.addEventListener('resize', movePointer);
    let first = steps[0] === connect && connected() ? 1 : 0;
    if (dfu) first = dfuIndex(window.getDfuPageState(), first);
    show(Math.min(first, steps.length - 1));
    action('locate').focus({preventScroll: true});
  }

  function filterPowerSteps() {
    steps = topics.power[1].filter(([selector]) => selector === '#connectbutton' ||
      !find(selector === '#liteIdleSettings' ? selector : '#liteBroadcastSettings').hidden);
  }

  function next() {
    // Recheck the device synchronously, even if a scheduled repaint is pending.
    if (setup() && resources.includes(steps[index])) show(index, true);
    if (action('next').disabled) return;
    const step = steps[index];
    if (topic === 'power' && step === connect && connected()) filterPowerSteps();
    if (step === profile && !available('externalResources')) return show(steps.indexOf(calendar[0]));
    if (step === resources[1]) {
      const status = resourceState();
      skipResources = status.state === 'verified';
      if (skipResources) return show(steps.indexOf(calendar[0]));
      lastRead = status.read;
      completedInstalls = status.completedInstalls;
    }
    if (step === resources[2] && resourceState().state !== 'blank') {
      return show(steps.indexOf(resources[4]));
    }
    if (index + 1 === steps.length) close();
    else show(index + 1);
  }

  function previous() {
    if (action('back').disabled) return;
    const step = steps[index];
    if (setup() && step === calendar[0]) {
      if (topic === 'start' && !available('externalResources')) return show(steps.indexOf(profile));
      if (skipResources) return show(steps.indexOf(resources[1]));
    }
    if (step === resources[4] && resourceState().state !== 'blank') return show(steps.indexOf(resources[2]));
    show(index - 1);
  }

  // Navigate through the same workspace links and tabs as a manual visit.
  // A sequence number prevents a delayed lazy import from reopening a past step.
  async function locate(selector, version) {
    const el = find(selector);
    if (!el) return;
    const workspace = el.closest('[data-workspace-panel]')?.dataset.workspacePanel;
    if (workspace) {
      if (!available(workspace)) {
        help.textContent = '当前设备不支持此功能。请从目录选择可用的教程。';
        return;
      }
      const link = find('#workspaceNav a[href="#' + workspace + '"]');
      if (!link.classList.contains('active')) link.click();
      if (['externalResources', 'todoWorkspace', 'calendarWorkspace'].includes(workspace)) {
        try { await window.ConsoleUI.ensureLazyWorkspaceBundle(); }
        catch {
          if (revision === version) help.textContent = '工具加载失败，请联网后点「定位」重试。';
          return;
        }
        if (revision !== version) return;
      }
    }
    const tab = el.closest('[data-resource-step]')?.dataset.resourceStep;
    if (tab) find('#resourceStepTab-' + tab).click();
    for (let details = el.closest('details'); details; details = details.parentElement.closest('details')) {
      details.open = true;
    }
    reserveSpace();
    requestAnimationFrame(() => {
      if (revision !== version) return;
      if (!el.getClientRects().length) {
        if (!dfu) help.textContent = '请先连接支持此功能的设备，或按上一步打开对应工具。然后点「定位」重试。';
        return;
      }
      target = el;
      el.classList.add('guide-target');
      el.scrollIntoView({behavior: 'instant', block: 'center', inline: 'nearest'});
      movePointer();
    });
  }

  function dfuIndex(state, current) {
    if (topic === 'retry') {
      if (state.canVerify || state.transferConfirmed) return steps.length - 1;
      return current;
    }
    if (state.canVerify) return steps.indexOf(upgrade[6]);
    if (state.transferConfirmed && !state.busy) return steps.indexOf(upgrade[7]);
    if (state.hasBootloader && state.busy) return steps.indexOf(upgrade[5]);
    if (state.hasPendingSession) return 4;
    if (!state.selfCheckPassed) return 0;
    if (!state.packageReady) return steps.indexOf(upgrade[1]);
    if (steps[current] === upgrade[3] || (topic === 'recovery' && [3, 4].includes(current))) return current;
    return steps.indexOf(upgrade[2]);
  }

  function dfuView(step, state) {
    const error = state.error ? state.error + ' ' : '';
    if (state.busy) {
      const writing = state.hasBootloader || step === upgrade[5];
      return { selector: '#dfuStatus', title: writing ? '升级中，请勿断电' : '等待设备响应',
        text: writing ? upgrade[5][2] : '保持页面打开，等待蓝牙操作完成。', wait: '请稍候', freeze: true };
    }
    if (topic === 'retry') {
      if (state.canVerify || state.transferConfirmed) {
        const [selector, title, text] = state.canVerify ? upgrade[6] : upgrade[7];
        return { selector, title, text: error + text, freeze: true,
          wait: state.canVerify ? '等待验证' : '', label: '完成教程' };
      }
      if (step[0] === '#dfuStartButton' && !state.hasPendingSession) {
        return { selector: '#dfuStatus', title: '没有可续传的会话',
          text: '请从目录重新进入升级流程。若设备仍在升级模式，选择「DfuTarg 兼容升级」。' };
      }
      if (step[0] === '#dfuAbandonSessionButton' && !state.hasPendingSession) {
        return { selector: '#dfuStatus', text: '当前没有待恢复的会话。请检查状态或导出日志。' };
      }
      return {};
    }
    if (step === upgrade[0]) return state.selfCheckPassed ? {} :
      { text: error + upgrade[0][2], wait: '等待自检' };
    if (step === upgrade[1] && !state.packageReady) return {
      text: error ? error + '请重新选择匹配的签名 OTA ZIP。' : step[2], wait: '等待选包'
    };
    if (step === upgrade[2]) return {
      selector: find('#dfuPrecheck').getClientRects().length ? '#dfuPrecheck' : '#dfuPackageFile',
      label: '已核对'
    };
    if (step === upgrade[3]) return { wait: '等待切换', text: error + step[2] };
    if (step === upgrade[4] || step[0] === '#dfuManualPickButton') {
      const text = state.hasBootloader ? '传输已停止。保留原包，点「继续写入原设备」。'
        : state.nameConfirmed ? '只选本次临时名称 ' + state.expectedName + '。选中后会开始写入，请保持供电。'
        : '仅保留目标设备在升级模式，再选 DfuTarg。核对实物、电量和包后才确认写入。';
      return { selector: state.hasPendingSession ? '#dfuStartButton' : step[0],
        text: error + text, wait: '等待写入', freeze: state.hasPendingSession };
    }
    if (step === upgrade[6]) return { text: error + step[2], wait: '等待验证', freeze: true };
    if (step === upgrade[7]) return { freeze: true, label: '完成教程' };
    return { text: error + step[2] };
  }

  function resourceView(step, state) {
    const pos = resources.indexOf(step);
    const retry = { selector: '#externalResourceRefresh', wait: '等待重读' };
    const editorError = find('#resourceEditorStatus.error')?.textContent;
    const error = find('#externalResourceStatus.error')?.textContent;
    if (pos >= 7 && state.differentDevice) return {
      selector: '#connectionBadge', title: '连接的设备已变化', text: '请断开当前设备，重新连接刚才发送资源的墨水屏。', wait: '等待原设备', freeze: true
    };
    if (state.busy) return { wait: '处理中', freeze: true, text: '请等待当前操作完成，保持设备供电和网页打开。' };
    if (pos === 0 || pos === 1 || pos >= 8) {
      if (state.retry) return { selector: '#externalResourceRetry', wait: '等待重试',
        text: (state.error || '上次发送中断。') + ' 请点「重试未完成资源」，完成后重新读取分区。' };
      if (state.state === 'error') return { ...retry, text: state.message + ' 请点「读取分区」重试，不要清空 Flash。' };
      if (state.state === 'unchecked') return { selector: '#externalResourceReadback', wait: '等待回读', text: (error || '') + state.message };
      if (state.state === 'unread' || (pos >= 8 && state.read === lastRead)) {
        return { ...retry, wait: '等待读取', text: error || '点「读取分区」，等待设备返回分区表和各模块校验结果。' };
      }
      if (pos === 0) return { title: '已读取设备分区', selector: '#externalResourceStatus',
        text: '点「下一步」查看检查结果。如需更新，点「读取分区」。' };
      if (state.state === 'verified') return { text: '设备资源已全部校验通过，可以继续。', label: pos === 8 ? '核对结果' : '设置日历' };
      const problem = state.state === 'blank' ? '分区表未安装或未提交。无需再次清空。' : '缺少：' + state.message + '。请先保留已有数据。';
      if (pos >= 8) return { ...retry, text: problem + ' 请重读确认，仍缺失时从目录重新进入「Full 外置 Flash 恢复」。' };
      return { text: problem + ' 下一步准备资源。', label: '准备资源' };
    }
    if (pos === 2 && state.loaded === false) return { wait: '等待生成',
      text: (editorError || '尚未载入资源。') + ' 请载入备份，或先导出工程再点「生成默认资源」。' };
    if (pos === 4 && !state.ready) return { wait: '等待生成', text: (editorError || '') + ' 检查编辑内容后点「重新生成并载入」。' };
    if (pos === 4) return { title: '资源已载入', selector: '#resourceEditorStatus', text: '无需重复生成。核对资源后点「下一步」。' };
    if (pos === 5 || pos === 6) {
      if (state.completedInstalls > completedInstalls && state.attempt === 'complete') {
        return { selector: '#externalResourceRecoveryStatus', text: '资源已提交并应用。请检查发送结果，再回到设备连接页核验。' };
      }
      if (state.attempt === 'failed' && state.retry) return { selector: '#externalResourceRetry', wait: '等待重试',
        text: (state.error || '发送未完成。') + ' 请点「重试未完成资源」。' };
      if (!state.ready) return { selector: '#resourceGenerate', wait: '等待生成', text: (editorError || '') + ' 请先重新生成并载入资源。' };
      return { selector: '#externalResourceInstall', wait: '等待发送', text: error || resources[5][2] };
    }
    return {};
  }

  function consoleView(step) {
    if (step[0] === '#openDfuPageButton') return { wait: '等待跳转' };
    if (step === resources[7] && connected() && resourceState().differentDevice) return resourceView(step, resourceState());
    if (step[0] === '#connectbutton') {
      if (connected()) return { selector: '#connectionBadge', text: '设备已连接，无需断开。' };
      if (badge.dataset.state === 'unsupported') return { wait: '蓝牙不可用', freeze: true, text: find('#connectionDetail').textContent };
      if (badge.dataset.state === 'connecting') return { wait: '正在连接', freeze: true, text: '正在连接和读取设备信息，请稍候。' };
      return { wait: '等待连接', freeze: true, text: connectionError || step[2] };
    }
    if (!setup()) return {};
    if (topic === 'flash' && !available('externalResources')) return {
      selector: '.header-device-info', text: '此设备不支持外置资源，请从目录选择「连接与首次显示」。', wait: '不适用'
    };
    if (resources.includes(step)) return resourceView(step, resourceState());
    if (step === calendar[1]) {
      if (calendarAccepted) return { label: '完成教程', text: '设备已接受日历模式。等屏幕刷新后核对日期和星期。' };
      return { wait: '等待切换', text: calendarAccepted === false ? '设备未接受切换。请检查连接日志，再点「日历模式」。' : step[2] };
    }
    return {};
  }

  function stage(step) {
    if (!setup()) return [catalog[topic][0], index + 1, steps.length];
    if (calendar.includes(step)) return ['设置显示', calendar.indexOf(step) + 1, calendar.length];
    const pos = resources.indexOf(step);
    if (pos < 0) return ['连接设备', index + 1, topic === 'start' ? 2 : 1];
    if (pos < 2) return ['检查资源', pos + 1, 2];
    if (pos < 7) return ['安装资源', pos - 1, 5];
    return ['验证资源', pos - 6, 3];
  }

  function show(i, refresh = false) {
    index = i;
    const step = steps[i];
    const view = dfu ? dfuView(step, window.getDfuPageState()) : consoleView(step);
    const [name, number, total] = stage(step);
    panel.querySelector('small').textContent = name + '　' + number + ' / ' + total;
    panel.querySelector('strong').textContent = view.title || step[1];
    help.textContent = view.text || step[2];
    progress.max = total;
    progress.value = number;
    action('back').disabled = i === 0 || !!view.freeze;
    action('next').disabled = !!view.wait;
    action('next').textContent = view.wait || view.label || (i === steps.length - 1 ? '结束教程' : '下一步');
    const selector = view.selector || step[0];
    if (refresh && target?.matches(selector) && target.getClientRects().length) return;
    clearTarget();
    locate(selector, ++revision);
  }

  trigger.addEventListener('click', openMenu);
  action('menu').onclick = openMenu;
  action('close').onclick = close;
  action('back').onclick = previous;
  action('next').onclick = next;
  action('locate').onclick = () => show(index);
  find('#weekStart')?.addEventListener('change', () => {
    calendarAccepted = null;
    if (setup() && steps[index] === calendar[1]) show(index, true);
  });
  document.addEventListener('keydown', event => {
    if (topic && event.key === 'Escape' && !find('dialog[open]') && !event.defaultPrevented) close();
  });

  let wasConnected = connected();
  if (badge) new MutationObserver(() => {
    const justConnected = !wasConnected && connected();
    const lost = wasConnected && !connected();
    wasConnected = connected();
    if (!topic) return;
    const step = steps[index];
    if (justConnected && step[0] === '#connectbutton') {
      connectionError = '';
      show(index, true);
      next();
    } else if (lost && steps[0] === connect) {
      const state = resourceState();
      const afterWrite = setup() && (resources.indexOf(step) >= 7 ||
        (step === resources[5] || step === resources[6]) && state.completedInstalls > completedInstalls);
      calendarAccepted = null;
      connectionError = afterWrite ? '资源发送后请等待刷新，再连接原设备核验。'
        : '连接已断开。请检查供电和蓝牙，重新连接原设备。';
      show(afterWrite ? steps.indexOf(resources[7]) : 0);
    } else if (step[0] === '#connectbutton') show(index, true);
  }).observe(badge, {attributes: true, attributeFilter: ['data-state']});

  // Transfer only the help intent, never device identifiers or DFU session data.
  window.FirstUseGuide = {
    handoff(page) {
      if (!topic) return;
      try { sessionStorage.setItem(key, page); } catch { /* manual entry remains available */ }
    },
    connectionError(message) {
      if (!topic || steps[index][0] !== '#connectbutton') return;
      connectionError = message;
      show(index, true);
    },
    modeResult(mode, accepted) {
      if (!setup() || mode !== 1 || steps[index] !== calendar[1]) return;
      calendarAccepted = !!accepted;
      show(index, true);
    },
    resourcesChanged() {
      if (!setup() || !resources.includes(steps[index])) return;
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        if (!setup() || !resources.includes(steps[index]) || !connected()) return;
        const state = resourceState();
        if (steps[index] === resources[5] && state.completedInstalls > completedInstalls && !state.busy) {
          show(steps.indexOf(resources[6]));
        } else show(index, true);
      }, 0);
    },
    dfuChanged(state) {
      if (dfu && topic) show(dfuIndex(state, index), true);
    }
  };
  window.addEventListener('load', () => {
    try {
      if (sessionStorage.getItem(key) !== (dfu ? 'dfu' : 'console')) return;
      sessionStorage.removeItem(key);
    } catch { return; }
    start(dfu ? 'upgrade' : 'start');
  });
})();
