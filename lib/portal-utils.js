'use strict';
// Pure portal helpers: shift dates, schedule validation and link normalization.
// Kept dependency-free so they can be unit-tested without booting the server.

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function normalizeLink(raw) {
    if (typeof raw !== 'string') return null;
    const value = raw.trim();
    if (!value || value.length > 2048) return null;
    let url;
    try { url = new URL(value); } catch (e) { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || !url.hostname.includes('.')) return null;
    url.username = '';
    url.password = '';
    url.hash = '';
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString();
}

function getShiftDate() {
    const d = new Date();
    if (d.getHours() < 12) {
        d.setDate(d.getDate() - 1);
    }
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function getWeekStart(d) {
    const x = new Date(d);
    const diff = (x.getDay() + 6) % 7; // days since Monday
    x.setDate(x.getDate() - diff);
    const y = x.getFullYear(), m = String(x.getMonth() + 1).padStart(2, '0'), dd = String(x.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
}

function normalizeWeekStartStr(v) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return getWeekStart(new Date());
    const parts = v.split('-').map(Number);
    const dt = new Date(parts[0], parts[1] - 1, parts[2]);
    if (Number.isNaN(dt.getTime())) return getWeekStart(new Date());
    return getWeekStart(dt);
}

const LEAVE_PRESETS = {
    'casual leave': 'Casual Leave',
    'emergency leave': 'Emergency Leave',
    'sick leave': 'Sick Leave',
    'annual leave': 'Annual Leave'
};

// A schedule cell is one of: a timed shift "HH:MM - HH:MM", "OFF", a preset
// leave label, or a short custom English note (e.g. "Half Day"). Leave/note
// cells carry no time and are treated exactly like OFF by all shift logic.
function normalizeScheduleCell(v) {
    const value = String(v || '').trim().replace(/\s+/g, ' ');
    if (!value) return null;
    if (value.toUpperCase() === 'OFF') return 'OFF';
    const preset = LEAVE_PRESETS[value.toLowerCase()];
    if (preset) return preset;
    const m = value.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (m) {
        const sh = parseInt(m[1], 10), sm = parseInt(m[2], 10), eh = parseInt(m[3], 10), em = parseInt(m[4], 10);
        if (sh > 23 || eh > 23 || sm > 59 || em > 59) return null;
        if (sh === eh && sm === em) return null;
        return `${String(sh).padStart(2, '0')}:${m[2]} - ${String(eh).padStart(2, '0')}:${m[4]}`;
    }
    // Anything time-like (a colon, a digit range, or an "OFF - ..." cell) that
    // is not a valid shift above is a malformed timing, never a note.
    if (value.includes(':') || /\d\s*-\s*\d/.test(value) || /^off\b/i.test(value)) return null;
    // Custom note: short plain English text only.
    if (value.length > 30) return null;
    if (!/^[A-Za-z][A-Za-z0-9 '&-]*$/.test(value)) return null;
    if (/[-']$/.test(value)) return null;
    return value;
}

function isTimedScheduleCell(v) {
    return typeof v === 'string' && /^\d{2}:\d{2} - \d{2}:\d{2}$/.test(v);
}

function validateScheduleDays(input) {
    const out = {};
    for (const d of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) {
        const raw = input && input[d] !== undefined ? input[d] : 'OFF';
        const normalized = normalizeScheduleCell(raw);
        if (!normalized) return { error: `Invalid schedule for ${d}: use a timing (HH:MM - HH:MM), OFF, or a leave/note (e.g. Casual Leave).` };
        out[d] = normalized;
    }
    return { days: out };
}

function getTeamShiftStartMs(now) {
    const x = new Date(now);
    x.setHours(12, 0, 0, 0);
    if (now.getHours() < 12) x.setDate(x.getDate() - 1);
    return x.getTime();
}

function addDaysStr(dateStr, n) {
    const parts = dateStr.split('-').map(Number);
    const x = new Date(parts[0], parts[1] - 1, parts[2]);
    x.setDate(x.getDate() + n);
    const y = x.getFullYear(), m = String(x.getMonth() + 1).padStart(2, '0'), dd = String(x.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
}

function formatWeekLabel(weekStart) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const parts = weekStart.split('-').map(Number);
    const mon = new Date(parts[0], parts[1] - 1, parts[2]);
    const sun = new Date(parts[0], parts[1] - 1, parts[2] + 6);
    return 'Mon ' + mon.getDate() + ' ' + months[mon.getMonth()] + ' - Sun ' + sun.getDate() + ' ' + months[sun.getMonth()];
}

function getTodayStr() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function getAgentShiftKey(schedFor, now) {
    const parseShift = (sched) => {
        if (typeof sched !== 'string') return null;
        const m = sched.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
        if (!m) return null;
        return { sh: parseInt(m[1], 10), sm: parseInt(m[2], 10), eh: parseInt(m[3], 10), em: parseInt(m[4], 10) };
    };
    const atTime = (d, h, mi) => {
        const x = new Date(d);
        x.setHours(h, mi, 0, 0);
        return x.getTime();
    };
    const nowMs = now.getTime();
    for (const offset of [0, 1]) {
        const d = new Date(now);
        d.setDate(d.getDate() - offset);
        const t = parseShift(schedFor(d));
        if (!t) continue;
        const S = atTime(d, t.sh, t.sm);
        let E = atTime(d, t.eh, t.em);
        if (E <= S) E += 24 * 3600 * 1000; // overnight shift ends next day
        if (S > nowMs) continue; // today's shift hasn't started yet
        if (nowMs <= E) return 'shift:' + S;
        return 'ended:' + E;
    }
    return 'sys:' + getShiftDate();
}

function getShiftProgressInfo(schedFor, now) {
    const parseShift = (sched) => {
        if (typeof sched !== 'string') return null;
        const m = sched.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
        if (!m) return null;
        return { sh: parseInt(m[1], 10), sm: parseInt(m[2], 10), eh: parseInt(m[3], 10), em: parseInt(m[4], 10) };
    };
    const atTime = (d, h, mi) => {
        const x = new Date(d);
        x.setHours(h, mi, 0, 0);
        return x.getTime();
    };
    const fmt = (ms) => {
        const d = new Date(ms);
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    };
    const nowMs = now.getTime();
    const windowOf = (d) => {
        const t = parseShift(schedFor(d));
        if (!t) return null;
        const S = atTime(d, t.sh, t.sm);
        let E = atTime(d, t.eh, t.em);
        if (E <= S) E += 24 * 3600 * 1000;
        return { S, E };
    };
    const info = (S, E) => ({ startMs: S, endMs: E, startLabel: fmt(S), endLabel: fmt(E) });
    const yest = new Date(now);
    yest.setDate(yest.getDate() - 1);
    const yw = windowOf(yest);
    const today = new Date(now);
    const tw = windowOf(today);
    // Overnight first: yesterday's shift may still be running past midnight
    if (yw && nowMs <= yw.E && (!tw || nowMs < tw.S)) {
        return { state: 'in', ...info(yw.S, yw.E) };
    }
    if (tw) {
        if (nowMs < tw.S) return { state: 'upcoming', ...info(tw.S, tw.E) };
        if (nowMs <= tw.E) return { state: 'in', ...info(tw.S, tw.E) };
        return { state: 'ended', ...info(tw.S, tw.E) };
    }
    if (yw) return { state: 'ended', ...info(yw.S, yw.E) };
    return { state: 'off' };
}

function getAgentShiftStartMs(schedFor, now) {
    const parseStart = (sched) => {
        const m = typeof sched === 'string' && sched.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
        return m ? { h: parseInt(m[1], 10), m: parseInt(m[2], 10) } : null;
    };
    const atTime = (d, t) => {
        const x = new Date(d);
        x.setHours(t.h, t.m, 0, 0);
        return x.getTime();
    };
    const todayStart = parseStart(schedFor(now));
    if (todayStart && now.getTime() >= atTime(now, todayStart)) {
        return atTime(now, todayStart);
    }
    const y = new Date(now);
    y.setDate(y.getDate() - 1);
    const yStart = parseStart(schedFor(y));
    if (yStart) return atTime(y, yStart);
    return getTeamShiftStartMs(now);
}

module.exports = { DAY_KEYS, normalizeLink, getShiftDate, getWeekStart, normalizeWeekStartStr, normalizeScheduleCell, isTimedScheduleCell, validateScheduleDays, getTeamShiftStartMs, addDaysStr, formatWeekLabel, getTodayStr, getAgentShiftKey, getShiftProgressInfo, getAgentShiftStartMs };
