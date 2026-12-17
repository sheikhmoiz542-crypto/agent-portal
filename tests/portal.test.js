'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../lib/portal-utils');

test('normalizeLink accepts and normalizes http/https links', () => {
    assert.equal(u.normalizeLink('HTTPS://EXAMPLE.COM/a/'), 'https://example.com/a');
    assert.equal(u.normalizeLink('https://example.com/a#frag'), 'https://example.com/a');
    assert.equal(u.normalizeLink('https://user:pass@example.com/a'), 'https://example.com/a');
});

test('normalizeLink rejects unsafe or invalid links', () => {
    assert.equal(u.normalizeLink(''), null);
    assert.equal(u.normalizeLink('javascript:alert(1)'), null);
    assert.equal(u.normalizeLink('https://localhost/a'), null);
    assert.equal(u.normalizeLink('not a link'), null);
});

test('schedule validation accepts OFF and shifts, rejects malformed cells', () => {
    assert.equal(u.normalizeScheduleCell('off'), 'OFF');
    assert.equal(u.normalizeScheduleCell('9:00 - 17:00'), '09:00 - 17:00');
    assert.equal(u.normalizeScheduleCell('OFF - 09:00'), null);
    assert.equal(u.normalizeScheduleCell('25:00 - 26:00'), null);
    assert.equal(u.normalizeScheduleCell('09:00 - 09:00'), null);
    const ok = u.validateScheduleDays({ mon: '17:00 - 02:00', tue: 'OFF', wed: 'OFF', thu: 'OFF', fri: 'OFF', sat: 'OFF', sun: 'OFF' });
    assert.equal(ok.days.mon, '17:00 - 02:00');
    const bad = u.validateScheduleDays({ mon: 'OFF - 09:00' });
    assert.match(bad.error, /Invalid schedule/);
});

test('week normalization returns Monday', () => {
    assert.equal(u.normalizeWeekStartStr('2026-12-01'), '2026-11-30'); // Tuesday -> Monday
    assert.equal(u.normalizeWeekStartStr('2026-11-30'), '2026-11-30');
    assert.equal(u.formatWeekLabel('2026-11-30'), 'Mon 30 Nov - Sun 6 Dec');
});

test('agent shift start handles overnight shifts and team fallback', () => {
    process.env.TZ = 'Asia/Karachi';
    const schedFor = () => '17:00 - 02:00';
    const during = new Date(2026, 10, 30, 19, 0, 0);
    assert.equal(new Date(u.getAgentShiftStartMs(schedFor, during)).getHours(), 17);
    const afterMidnight = new Date(2026, 11, 1, 1, 0, 0);
    const start = new Date(u.getAgentShiftStartMs(schedFor, afterMidnight));
    assert.equal(start.getDate(), 30);
    assert.equal(start.getHours(), 17);
    const off = new Date(2026, 10, 30, 19, 0, 0);
    assert.equal(new Date(u.getAgentShiftStartMs(() => 'OFF', off)).getHours(), 12);
});

test('shift key changes at shift end and progress reports state', () => {
    const schedFor = () => '17:00 - 02:00';
    const during = new Date(2026, 10, 30, 19, 0, 0);
    assert.match(u.getAgentShiftKey(schedFor, during), /^shift:/);
    assert.equal(u.getShiftProgressInfo(schedFor, during).state, 'in');
    const gap = new Date(2026, 10, 30, 10, 0, 0);
    assert.match(u.getAgentShiftKey(schedFor, gap), /^ended:/);
    assert.equal(u.getShiftProgressInfo(() => 'OFF', gap).state, 'off');
});

test('schedule validation accepts leave presets and custom notes', () => {
    assert.equal(u.normalizeScheduleCell('casual leave'), 'Casual Leave');
    assert.equal(u.normalizeScheduleCell('EMERGENCY   LEAVE'), 'Emergency Leave');
    assert.equal(u.normalizeScheduleCell(' Sick Leave '), 'Sick Leave');
    assert.equal(u.normalizeScheduleCell('annual leave'), 'Annual Leave');
    assert.equal(u.normalizeScheduleCell('Half Day'), 'Half Day');
    assert.equal(u.normalizeScheduleCell('  Family   Function '), 'Family Function');
    assert.equal(u.normalizeScheduleCell('Training'), 'Training');
    const ok = u.validateScheduleDays({ mon: 'Casual Leave', tue: 'Half Day', wed: '17:00 - 02:00', thu: 'OFF', fri: 'OFF', sat: 'OFF', sun: 'OFF' });
    assert.equal(ok.days.mon, 'Casual Leave');
    assert.equal(ok.days.tue, 'Half Day');
});

test('schedule validation rejects malformed timings and unsafe notes', () => {
    assert.equal(u.normalizeScheduleCell('17:00-25:00'), null);
    assert.equal(u.normalizeScheduleCell('9-5'), null);
    assert.equal(u.normalizeScheduleCell('OFF - leave'), null);
    assert.equal(u.normalizeScheduleCell('<script>alert(1)</script>'), null);
    assert.equal(u.normalizeScheduleCell('x'.repeat(31)), null);
    assert.equal(u.normalizeScheduleCell(''), null);
    assert.equal(u.normalizeScheduleCell('   '), null);
});

test('leave/note cells behave like OFF in shift logic', () => {
    const now = new Date(2026, 11, 17, 19, 0, 0);
    assert.equal(u.getShiftProgressInfo(() => 'Casual Leave', now).state, 'off');
    assert.equal(u.getShiftProgressInfo(() => 'Half Day', now).state, 'off');
    assert.match(u.getAgentShiftKey(() => 'Emergency Leave', now), /^sys:/);
    assert.equal(new Date(u.getAgentShiftStartMs(() => 'Sick Leave', now)).getHours(), 12);
    assert.equal(u.isTimedScheduleCell('17:00 - 02:00'), true);
    assert.equal(u.isTimedScheduleCell('Casual Leave'), false);
    assert.equal(u.isTimedScheduleCell('OFF'), false);
});
