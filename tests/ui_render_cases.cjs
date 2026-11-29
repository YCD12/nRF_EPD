// Generate both Flash payloads and expected web pixels from the editable model.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const defaults = require('../html/js/ui_tools/resource_defaults.js');
const ui = require('../html/js/ui_tools/ui_model.js'), render = require('../html/js/ui_tools/ui_preview.js');
const todo = require('../html/js/todo_calendar.js');
const annotationVM = { TextEncoder, TextDecoder, Uint8Array, DataView, console };
require('node:vm').runInNewContext(fs.readFileSync('html/js/calendar_annotations.js', 'utf8') + '\nglobalThis.api=CalendarAnnotations;', annotationVM);
const annotations = annotationVM.api;
const glyphs = require('../html/js/font_builder.js');
const dir = process.argv[2];
fs.mkdirSync(dir, { recursive: true });
const fonts = ['wqy9_t_lunar', 'wqy12_t_lunar', 'helvB18_tn'].map(n => new Uint8Array(fs.readFileSync(`html/resources/fonts/u8g2_font_${n}.bin`)));
const now = 1789347600;
const tasks = { items: [{ id: 1, text: 'Read a long UTF8 title 中文', resident: true, completed: false, start: 0, end: 0 },
        { id: 2, text: 'Active', resident: false, completed: false, start: now - 30, end: now + 60 },
        { id: 3, text: 'Expired title wraps across two lines for validation', resident: false, completed: false, start: now - 600, end: now - 10 },
        { id: 4, text: 'Upcoming', resident: false, completed: false, start: now + 60, end: now + 600 }], limit: 5, fontSize: 12, leadMinutes: 10, retainMinutes: 5 };
const annos = [{ date: '2026-09-14', label: '会', fontSize: 12, color: 1, position: 0 },
    { date: '2026-09-25', label: 'A1', fontSize: 9, color: 0, position: 1 },
    { date: '2026-09-20', label: '', fontSize: 0, color: 2, position: 0 }];
const cases = [];
function add(name, mode, layout = ui.defaults(), config = { items: [], limit: 5, fontSize: 12 }, extra = {}) {
    cases.push({ name, mode, layout, config, todoCounts: true, timestamp: now, week_start: 1, temperature: -12, voltage_mv: 3100, ssid: 'NRF_EPD_LONG_0123456789', ...extra });
}
for (let mode = 1; mode <= 5; mode++)
    add('default-' + mode, mode);
for (const mode of [4, 5])
    add('tasks-' + mode, mode, ui.defaults(), tasks, { annotations: annos });
add('full-three-tasks', 5, ui.defaults(), { ...tasks, items: tasks.items.slice(0, 3) });
add('full-header-maximum', 5, ui.defaults(), { ...tasks, limit: 8,
    items: Array.from({length: 32}, (_, index) => ({ id: index + 1, text: '123', resident: true,
        completed: index === 31, start: 0, end: 0 })) }, { temperature: 127 });
const narrowTitle = ui.defaults();
narrowTitle.components.find(c => c.id === 48).width = 60;
add('todo-narrow-title', 5, narrowTitle, tasks);
const fiveTasks = { ...tasks, items: [...tasks.items,
    { id: 5, text: 'Another long title should stay within its own column', resident: true, completed: false, start: 0, end: 0 }] };
add('full-odd-columns', 5, ui.defaults(), fiveTasks);
const narrowFull = ui.defaults();
narrowFull.components.find(c => c.id === 21).width = 679;
add('full-narrow-pane', 5, narrowFull, fiveTasks);
const moved = ui.defaults();
Object.assign(moved.components.find(c => c.id === 23), { x: 440, y: 8, width: 180, foreground: 2 });
moved.components.find(c => c.id === 22).text = ['待办 {todo_count}/{todo_daily}'];
for (const c of moved.components.filter(c => c.kind === 6))
    Object.assign(c.style, { marker_size: 11, active_color: 0, expired_color: 2, text_inset: 20, strike_width: 2, line_gap: 7 });
for (const c of moved.components.filter(c => c.kind === 2 && c.id < 47)) {
    c.height = Math.min(c.height + 3, 480 - c.y);
    c.foreground = 2;
}
for (const mode of [4, 5])
    add('resource-edit-' + mode, mode, moved, tasks, { annotations: annos });
const cal = ui.defaults();
for (const c of cal.components.filter(c => c.kind === 3))
    Object.assign(c.style, { today_radius: 19, today_y: 2, label_gap: 8, grid_dot: 2, grid_gap: 7, weekend_color: 0, corner_pad: 7, holiday_text_x: 28, holiday_circle_x: 34, dot_radius: 4, dot_pad: 11, ascii_small: 0 });
for (const mode of [1, 2, 4])
    add('calendar-style-' + mode, mode, cal, tasks, { annotations: annos });
const clock = ui.defaults();
for (const c of clock.components.filter(c => c.kind === 4)) {
    Object.assign(c.style, { horizontal_length: 4, vertical_length: 6, offset_x: -2, offset_y: 2, colon_width: 1, colon_height: 1, digit_1: 0x7f });
}
for (const mode of [2, 3])
    add('clock-shape-' + mode, mode, clock, tasks);
for (const mode of [2, 3])
    add('jieqi-' + mode, mode, ui.defaults(), undefined, { timestamp: Math.floor(Date.UTC(2026, 8, 23, 9) / 1000) });
for (const mode of [1, 3])
    add('sync-' + mode, mode, ui.defaults(), undefined, { timestamp: Math.floor(Date.UTC(2025, 0, 1, 9) / 1000) });
add('six-rows', 4, ui.defaults(), { ...tasks, limit: 8, fontSize: 9 }, { annotations: annos, week_start: 6, temperature: -128 });
const clipped = ui.defaults();
Object.assign(clipped.components.find(c => c.id === 20), { x: 70, y: 90, width: 180, height: 330 });
add('narrow-pane', 4, clipped, tasks, { annotations: annos });
const hidden = ui.defaults();
hidden.components.find(c => c.id === 23).flags = 1;
add('hidden-temp', 5, hidden, tasks);
add('voltage-rounding',1,ui.defaults(),undefined,{voltage_mv:3150});
const battery = ui.defaults();
battery.components.find(c => c.id === 26).text = ['{battery}%'];
for (const mv of [3000, 2800, 2500, 2000])
    add('battery-' + mv, 1, battery, undefined, { voltage_mv: mv });
const holidayBackground=ui.defaults();holidayBackground.components.find(c=>c.id===3).background=0;
add('holiday-background',1,holidayBackground,undefined,{timestamp:Math.floor(Date.UTC(2026,8,25,9)/1000),annotations:annos});

const cornerDate = '2026-11-25';
const cornerLabel = { date: cornerDate, label: '国庆节', fontSize: 12, color: 0, position: 1 };
const cornerRuntime = { timestamp: Date.UTC(2026, 10, 25, 12) / 1000, week_start: 1 };
for (const mode of [1, 2, 4]) {
    const layout = ui.defaults();
    const grid = layout.components.find(c => c.id === (mode === 1 ? 3 : 9));
    const cw = Math.floor(grid.width / 7), ch = Math.floor(grid.height / 6);
    const x = grid.x + 2 * cw, y = grid.y + 4 * ch, dateTop = mode === 1 ? 18 : 15;
    const runtime = { ...cornerRuntime, mode };
    const before = render.render(layout, defaults.calendar(), fonts, runtime);
    const large = render.render(layout, defaults.calendar(), fonts, runtime, {}, [cornerLabel]);
    const small = render.render(layout, defaults.calendar(), fonts, runtime, {}, [{ ...cornerLabel, fontSize: 9 }]);
    let cornerInk = 0;
    for (let row = 0; row < ch; row++) for (let col = 0; col < cw; col++) {
        const at = (y + row) * 800 + x + col;
        if (row >= dateTop) assert.equal(large[at], before[at], 'corner reached the date or footer');
        else if (large[at] === 0 && before[at] !== 0) cornerInk++;
    }
    assert.ok(cornerInk > 0, 'the three characters must fit');
    assert.equal(Buffer.from(large).equals(Buffer.from(small)), mode !== 1, 'only the split grid needs the small font');
    add('chinese-corner-' + mode, mode, layout, undefined, { ...cornerRuntime, annotations: [cornerLabel] });
}

const legacySplit = ui.defaults();
const legacyGrid = legacySplit.components.find(c => c.id === 9);
Object.assign(legacyGrid, { y: 136, height: 284 });
Object.assign(legacyGrid.style, { cell_y: 3, label_gap: 3, today_y: -3, today_radius: 26, corner_pad: 4 });
const renderLegacyCorner = label => render.render(legacySplit, defaults.calendar(), fonts,
    { ...cornerRuntime, mode: 4 }, {}, [label]);
assert.deepEqual(renderLegacyCorner(cornerLabel), renderLegacyCorner({ ...cornerLabel, fontSize: 9 }));
assert.notDeepEqual(renderLegacyCorner(cornerLabel), renderLegacyCorner({ ...cornerLabel, label: '' }));
add('chinese-corner-legacy-split', 4, legacySplit, undefined, { ...cornerRuntime, annotations: [cornerLabel] });

const overflow = { ...cornerLabel, label: 'WWWWWWWWW' };
const renderSplitCorner = label => render.render(ui.defaults(), defaults.calendar(), fonts,
    { ...cornerRuntime, mode: 4 }, {}, [label]);
assert.deepEqual(renderSplitCorner(overflow), renderSplitCorner({ ...overflow, label: '' }));
add('chinese-corner-overflow', 4, ui.defaults(), undefined, { ...cornerRuntime, annotations: [overflow] });
const holidayRuntime = { timestamp: Date.UTC(2026, 9, 3, 12) / 1000, week_start: 5 };
const holidayLabels = [
    { ...cornerLabel, date: '2026-10-03' }, // Rest day and today
    { ...cornerLabel, date: '2026-10-10', label: 'A1' }, // Makeup workday
];
const calendar = defaults.calendar();
const withoutOverriddenBadges = {
    ...calendar,
    holidays: calendar.holidays.filter(h => h.month !== 10 || (h.day !== 3 && h.day !== 10)),
};
for (const mode of [1, 4]) {
    const layout = ui.defaults(), runtime = { ...holidayRuntime, mode };
    const fallbackLabel = { ...cornerLabel, date: '2026-10-07', label: '' };
    const labels = [...holidayLabels, mode === 4 ? { ...fallbackLabel, label: overflow.label } : fallbackLabel];
    const draw = (cal, labels = []) => render.render(layout, cal, fonts, runtime, {}, labels);
    const equal = (left, right) => Buffer.from(left).equals(Buffer.from(right));
    assert.ok(!equal(draw(calendar), draw(withoutOverriddenBadges)), 'unannotated holidays must have badges');
    assert.ok(equal(draw(calendar, labels), draw(withoutOverriddenBadges, [...holidayLabels, fallbackLabel])),
        'visible corner labels suppress both badge types; a fallback dot preserves the badge');
    add('chinese-corner-with-holiday-' + mode, mode, layout, undefined, { ...holidayRuntime, annotations: labels });
}

function assertTextBackdrop(plain, blackText, decorated, [x, y, width, height], color) {
    const ink = new Set();
    let left = x + width, top = y + height, right = x, bottom = y;
    for (let row = y; row < y + height; row++) for (let col = x; col < x + width; col++) {
        const i = row * 800 + col;
        if (blackText[i] !== 0 || plain[i] === 0) continue;
        ink.add(i);
        left = Math.min(left, col);
        top = Math.min(top, row);
        right = Math.max(right, col);
        bottom = Math.max(bottom, row);
    }
    assert.ok(ink.size > 20, 'the reference glyphs must have visible strokes');
    const background = color === 1 ? 0 : 1;
    for (let row = top; row <= bottom; row++) for (let col = left; col <= right; col++) {
        const i = row * 800 + col;
        assert.equal(decorated[i], ink.has(i) ? color : background,
            'every stroke of the label must contrast with its backdrop');
    }
}

const split = ui.defaults();
const splitGrid = split.components.find(c => c.id === 9);
const cellWidth = Math.floor(splitGrid.width / 7), cellHeight = Math.floor(splitGrid.height / 6);
const restCorner = [splitGrid.x + cellWidth, splitGrid.y + cellHeight, cellWidth, 15];
const withoutRest = { ...calendar, holidays: calendar.holidays.filter(h => h.month !== 10 || h.day !== 3) };
for (const [color, currentDay] of [[1, 11], [2, 3]]) {
    const runtime = { ...holidayRuntime, timestamp: Date.UTC(2026, 9, currentDay, 12) / 1000, mode: 4 };
    const annotation = { ...holidayLabels[0], color };
    const plain = render.render(split, withoutRest, fonts, runtime);
    const blackText = render.render(split, withoutRest, fonts, runtime, {}, [holidayLabels[0]]);
    const decorated = render.render(split, calendar, fonts, runtime, {}, [annotation]);
    assertTextBackdrop(plain, blackText, decorated, restCorner, color);
    assert.ok(Buffer.from(decorated).equals(Buffer.from(render.render(split, withoutRest, fonts, runtime, {}, [annotation]))),
        'the contrasting annotation must still suppress the rest badge');
    add('corner-contrast-' + color, 4, split, undefined, { ...runtime, annotations: [annotation] });
}

const leftBadge = ui.defaults();
const leftGrid = leftBadge.components.find(c => c.id === 9);
Object.assign(leftGrid.style, { holiday_text_x: -10, holiday_circle_x: -5 });
const withoutWork = { ...calendar, holidays: calendar.holidays.filter(h => h.month !== 10 || h.day !== 10) };
const leftRuntime = { ...holidayRuntime, timestamp: Date.UTC(2026, 9, 11, 12) / 1000, mode: 4 };
const leftFrame = render.render(leftBadge, calendar, fonts, leftRuntime);
const noWorkFrame = render.render(leftBadge, withoutWork, fonts, leftRuntime);
let leftBadgeInk = 0;
const workX = splitGrid.x + cellWidth, workY = splitGrid.y + 2 * cellHeight;
for (let y = workY; y < workY + cellHeight; y++) for (let x = workX; x < workX + cellWidth; x++) {
    const i = y * 800 + x;
    if (leftFrame[i] === noWorkFrame[i]) continue;
    assert.ok(x < workX + 16, 'work badge must retain its configured position left of the date');
    leftBadgeInk++;
}
assert.ok(leftBadgeInk > 60, 'an unannotated day keeps the entire left badge');
add('left-holiday-badge', 4, leftBadge, undefined, leftRuntime);
add('left-today-holiday-badge', 4, leftBadge, undefined, { ...leftRuntime, timestamp: Date.UTC(2026, 9, 10, 12) / 1000 });

const redCaption = ui.defaults();
redCaption.components.find(c => c.id === 3).foreground = 2;
const captionRuntime = { ...cornerRuntime, mode: 1 };
const withoutLunarText = { ...calendar, date_names: calendar.date_names.map(() => '') };
assertTextBackdrop(render.render(ui.defaults(), withoutLunarText, fonts, captionRuntime),
    render.render(ui.defaults(), calendar, fonts, captionRuntime),
    render.render(redCaption, calendar, fonts, captionRuntime), [232, 381, 111, 23], 2);
add('today-red-caption', 1, redCaption, undefined, captionRuntime);
// Red and black share one plane in mono mode. The red-foreground preview
// exercises the same contrast rule and supplies the expected pixels.
add('today-mono-caption', 1, ui.defaults(), undefined, { ...captionRuntime, color: 1, previewLayout: redCaption });

(async () => {
    const styled = { ...fiveTasks, fontSize: 20, fontBold: true, fontItalic: true, limit: 6 };
    const requests = todo.fontRequests.call({ ...todo, ...styled });
    const custom = (await glyphs.extendFonts(fonts, requests, { rasterize: async () => ({ width: 5, height: 15, x: -2, y: -2, advance: 8, pixels: new Uint8Array(75).fill(1) }) })).fonts;
    add('custom-font', 4, ui.defaults(), styled, { fonts: custom, annotations: annos });
    const paddedFull = ui.defaults();
    paddedFull.components.find(c => c.id === 21).style.two_line_padding = 60;
    add('full-padded-columns', 5, paddedFull, styled, { fonts: custom });
    const largeTasks = { ...tasks, fontSize: 24 };
    const largeRequests = todo.fontRequests.call({ ...todo, ...largeTasks });
    const largeTodoFonts = (await glyphs.extendFonts(fonts, largeRequests, {
        rasterize: async () => ({ width: 8, height: 20, x: -2, y: -2, advance: 10, pixels: new Uint8Array(160).fill(1) }),
    })).fonts;
    add('full-large-single-column', 5, ui.defaults(), largeTasks, { fonts: largeTodoFonts });
    const large = fonts.map(f => f.slice());
    large[0].set([30, 38, 252, 248, 30, 248, 30, 248], 9);
    add('external-metrics', 1, ui.defaults(), undefined, { fonts: large });
    const manifests = [];
    for (const c of cases) {
        const folder = path.join(dir, c.name);
        fs.mkdirSync(folder, { recursive: true });
        const activeFonts = c.fonts || fonts;
        activeFonts.forEach((font, i) => fs.writeFileSync(path.join(folder, `font${i}.bin`), font));
        fs.writeFileSync(path.join(folder, 'ui.bin'), ui.encode(c.layout));
        fs.writeFileSync(path.join(folder, 'todo.bin'), todo.pack(c.config));
        const annoAPI = { ...annotations, annotations: (c.annotations || []).slice().sort((a, b) => a.date.localeCompare(b.date)) };
        fs.writeFileSync(path.join(folder, 'annotations.bin'), annotations.pack.call(annoAPI));
        const pixelData = render.render(c.previewLayout || c.layout, defaults.calendar(), activeFonts, c, c.config, c.annotations || []);
        fs.writeFileSync(path.join(folder, 'web.pixels'), c.color === 1 ? pixelData.map(p => p === 2 ? 0 : p) : pixelData);
        manifests.push({ name: c.name, mode: c.mode, timestamp: c.timestamp, week: c.week_start, temperature: c.temperature, ssid: c.ssid, voltage: c.voltage_mv, color: c.color ?? 2 });
    }
    fs.writeFileSync(path.join(dir, 'cases.json'), JSON.stringify(manifests));
})().catch(error => { console.error(error); process.exitCode = 1; });
