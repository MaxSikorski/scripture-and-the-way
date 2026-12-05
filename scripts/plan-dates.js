#!/usr/bin/env node
/**
 * Scripture & The Way — which days need a post right now, and how long to wait?
 *
 * Default: prints the dates (YYYY-MM-DD, space-separated) the daily workflow
 * should write on this run, or nothing when there is no work:
 *
 *   - today first, once it is BLOG_HOUR or later in BLOG_TZ and today has no post
 *   - then any earlier day in the last BACKFILL_DAYS with no post, oldest first,
 *     at any hour (a day the scheduler skipped is filled in by the next run)
 *
 * Every trigger, scheduled or manual, obeys the same clock: no run ever writes
 * a day before BLOG_HOUR on that day. Days before the first post in blog/ are
 * never filled, so a fresh fork does not start with a week of back-dated posts.
 *
 * --wait-seconds  prints how long a run that arrived early should sleep to
 *                 reach BLOG_HOUR today (0 if it is already past, or more
 *                 than MAX_WAIT_SEC away). GitHub's scheduler runs hours late,
 *                 so an overnight run waits for 6:00 instead of exiting.
 * --github-output prints two lines for $GITHUB_OUTPUT from ONE reading of the clock:
 *                 dates=<the dates above> and due_day=<today, once it is BLOG_HOUR
 *                 or later, else empty>. verify-live checks that exact day, so a run
 *                 that plans at 11:59 PM is not checked against the next day.
 *
 * Usage:  node scripts/plan-dates.js [--wait-seconds | --github-output | --self-test]
 * Env:    BLOG_TZ (America/New_York), BLOG_HOUR (6), BACKFILL_DAYS (7),
 *         PLAN_NOW (an ISO time to plan for, only for offline tests)
 */

const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WAIT_SEC = 19200;  // 5 h 20 min: leaves 40 min of a hosted job's 6-hour limit to write
const WAKE_BUFFER_SEC = 5;   // wake a few seconds after 6:00, never a few seconds before

// A post file: YYYY-MM-DD.json or YYYY-MM-DD-<anything>.json, the same rule
// generate-blog.js uses when it decides whether a day already has a post.
const POST_FILE = /^\d{4}-\d{2}-\d{2}(?:-.+)?\.json$/;

function localParts(now, tz) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(now);
    const str = type => parts.find(p => p.type === type).value;
    const num = type => parseInt(str(type), 10);
    return {
        year: num('year'), month: num('month'), day: num('day'),
        hour: num('hour'), minute: num('minute'), second: num('second'),
        today: `${str('year')}-${str('month')}-${str('day')}`
    };
}

function shiftDay(dateStr, days) {
    return new Date(Date.parse(dateStr + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10);
}

// How far tz is ahead of UTC at the instant ms (negative in the Americas).
function tzOffsetMs(ms, tz) {
    const whole = Math.floor(ms / 1000) * 1000;
    const p = localParts(new Date(whole), tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - whole;
}

/**
 * Seconds to sleep until BLOG_HOUR:00 today in tz (plus a small buffer), or 0
 * when it is already BLOG_HOUR or later, or BLOG_HOUR is more than maxWaitSec away.
 * Pure Node, so it works the same on GitHub's Linux runners and on a Mac.
 */
function waitSeconds({ now, tz, blogHour, maxWaitSec = MAX_WAIT_SEC, bufferSec = WAKE_BUFFER_SEC }) {
    const p = localParts(now, tz);
    if (p.hour >= blogHour) return 0;
    const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, blogHour, 0, 0);
    const off1 = tzOffsetMs(wallAsUtc, tz);           // two passes get the offset right
    const off2 = tzOffsetMs(wallAsUtc - off1, tz);    // on daylight-saving days
    const dueMs = wallAsUtc - off2;
    const diffSec = Math.ceil((dueMs - now.getTime()) / 1000);
    if (diffSec <= 0 || diffSec > maxWaitSec) return 0;
    return diffSec + bufferSec;
}

/**
 * Pure planning function.
 * @returns {string[]} dates to write: today first (if due), then missing earlier days oldest first
 */
function plan({ now, tz, blogHour, backfillDays, files }) {
    const posted = new Set(files.filter(f => POST_FILE.test(f)).map(f => f.slice(0, 10)));
    const { today, hour } = localParts(now, tz);
    const dates = [];

    if (hour >= blogHour && !posted.has(today)) dates.push(today);

    if (posted.size > 0) {
        const first = [...posted].sort()[0];
        for (let back = backfillDays; back >= 1; back--) {
            const day = shiftDay(today, -back);
            if (day > first && !posted.has(day)) dates.push(day);
        }
    }
    return dates;
}

function selfTest() {
    const base = { tz: 'America/New_York', blogHour: 6, backfillDays: 7 };
    const range = (from, to) => {
        const out = [];
        for (let d = from; d <= to; d = shiftDay(d, 1)) out.push(`${d}.json`);
        return out;
    };
    const upTo = last => range('2026-11-01', last);
    const days = files => files.map(f => f.slice(0, 10));

    const planCases = [
        ['5:59:59 AM EST: today not due yet',
            { now: '2026-12-05T10:59:59Z', files: upTo('2026-12-04') }, []],
        ['6:00:00 AM EST: today due',
            { now: '2026-12-05T11:00:00Z', files: upTo('2026-12-04') }, ['2026-12-05']],
        ['5:59:59 AM EDT (summer): today not due yet',
            { now: '2026-07-15T09:59:59Z', files: range('2026-07-01', '2026-07-14') }, []],
        ['6:00:00 AM EDT (summer): today due',
            { now: '2026-07-15T10:00:00Z', files: range('2026-07-01', '2026-07-14') }, ['2026-07-15']],
        ['after 6, today already posted',
            { now: '2026-12-05T15:07:00Z', files: upTo('2026-12-05') }, []],
        ['12:01 AM EST: fills a missed yesterday only, never today early',
            { now: '2026-12-05T05:01:00Z', files: upTo('2026-12-03') }, ['2026-12-04']],
        ['the Dec 1 skip: 2:50 AM next day fills yesterday only',
            { now: '2026-12-02T07:50:00Z', files: upTo('2026-11-30') }, ['2026-12-01']],
        ['the Dec 1 skip: after 6, today first, then yesterday',
            { now: '2026-12-02T12:23:00Z', files: upTo('2026-11-30') }, ['2026-12-02', '2026-12-01']],
        ['gap in the middle plus today: today first, then the gap',
            { now: '2026-12-04T16:30:00Z', files: [...upTo('2026-12-01'), '2026-12-03.json'] }, ['2026-12-04', '2026-12-02']],
        ['7 PM Eastern is still the same day (UTC has rolled over)',
            { now: '2026-12-01T00:30:00Z', files: upTo('2026-11-29') }, ['2026-11-30']],
        ['long outage: today, then the last BACKFILL_DAYS oldest first',
            { now: '2026-12-25T15:00:00Z', files: upTo('2026-12-01') },
            ['2026-12-25', ...days(range('2026-12-18', '2026-12-24'))]],
        ['empty blog/ never backfills',
            { now: '2026-12-05T15:00:00Z', files: [] }, ['2026-12-05']],
        ['days before the first post are not filled',
            { now: '2026-12-05T15:00:00Z', files: ['2026-12-04.json'] }, ['2026-12-05']],
        ['suffixed files count as posted (same rule as generate-blog.js)',
            { now: '2026-12-05T09:07:00Z', files: [...upTo('2026-12-02'), '2026-12-03-long.json', '2026-12-04-1.json'] }, []],
        ['a non-json file does not count as posted',
            { now: '2026-12-05T12:00:00Z', files: [...upTo('2026-12-04'), '2026-12-05.md'] }, ['2026-12-05']],
        ['fall-back day (Nov 1): 5:30 AM EST waits',
            { now: '2026-11-01T10:30:00Z', files: range('2026-10-20', '2026-10-31') }, []],
        ['fall-back day (Nov 1): 6:30 AM EST posts',
            { now: '2026-11-01T11:30:00Z', files: range('2026-10-20', '2026-10-31') }, ['2026-11-01']],
        ['other timezone and hour',
            { now: '2026-12-05T06:30:00Z', files: upTo('2026-12-04'), tz: 'Europe/Warsaw', blogHour: 7 }, ['2026-12-05']],
    ];

    const waitCases = [
        ['Dec 5 run at 2:31:50 AM EST waits 12490 s + 5', '2026-12-05T07:31:50Z', 12495],
        ['12:40:00 AM EST (5 h 20 min away) waits the maximum', '2026-12-05T05:40:00Z', 19205],
        ['12:39:59 AM EST (1 s too early) does not wait', '2026-12-05T05:39:59Z', 0],
        ['11:59:59 PM EST never waits (6 AM today is past)', '2026-12-05T04:59:59Z', 0],
        ['5:59:59 AM EST waits 1 s + 5', '2026-12-05T10:59:59Z', 6],
        ['6:00:00 AM EST does not wait', '2026-12-05T11:00:00Z', 0],
        ['spring-forward Mar 8, 1:30 AM EST waits 3.5 h + 5', '2026-03-08T06:30:00Z', 12605],
        ['spring-forward Mar 8, 12:00:01 AM EST waits 5 h - 1 s + 5', '2026-03-08T05:00:01Z', 18004],
        ['fall-back Nov 1, first 1:30 AM EDT (5.5 h away) does not wait', '2026-11-01T05:30:00Z', 0],
        ['fall-back Nov 1, first 1:40 AM EDT waits the maximum', '2026-11-01T05:40:00Z', 19205],
        ['fall-back Nov 1, second 1:30 AM EST waits 4.5 h + 5', '2026-11-01T06:30:00Z', 16205],
        ['summer: 2:00 AM EDT waits 4 h + 5', '2026-07-15T06:00:00Z', 14405],
    ];

    let failed = 0;
    for (const [name, input, expected] of planCases) {
        const got = plan({ ...base, ...input, now: new Date(input.now) });
        const ok = JSON.stringify(got) === JSON.stringify(expected);
        if (!ok) failed++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       expected ${JSON.stringify(expected)}\n       got      ${JSON.stringify(got)}`}`);
    }
    for (const [name, iso, expected] of waitCases) {
        const got = waitSeconds({ now: new Date(iso), tz: base.tz, blogHour: base.blogHour });
        const ok = got === expected;
        if (!ok) failed++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       expected ${expected}, got ${got}`}`);
    }
    const total = planCases.length + waitCases.length;
    console.log(failed ? `${failed} of ${total} cases FAILED` : `all ${total} cases passed`);
    process.exit(failed ? 1 : 0);
}

if (process.argv.includes('--self-test')) selfTest();

const tz = process.env.BLOG_TZ || 'America/New_York';
const blogHour = Number(process.env.BLOG_HOUR || '6');
const backfillDays = Number(process.env.BACKFILL_DAYS || '7');
const now = process.env.PLAN_NOW ? new Date(process.env.PLAN_NOW) : new Date();
// Fail loudly on bad settings: an empty answer would look like "nothing to do".
if (!Number.isInteger(blogHour) || blogHour < 0 || blogHour > 23) {
    console.error(`[Plan] Invalid BLOG_HOUR "${process.env.BLOG_HOUR}"`); process.exit(1);
}
if (!Number.isInteger(backfillDays) || backfillDays < 0) {
    console.error(`[Plan] Invalid BACKFILL_DAYS "${process.env.BACKFILL_DAYS}"`); process.exit(1);
}
if (Number.isNaN(now.getTime())) {
    console.error(`[Plan] Invalid PLAN_NOW "${process.env.PLAN_NOW}"`); process.exit(1);
}
const local = localParts(now, tz);  // throws (exit 1) on an unknown BLOG_TZ

if (process.argv.includes('--wait-seconds')) {
    const secs = waitSeconds({ now, tz, blogHour });
    console.error(secs > 0 ? `[Wait] Arrived early: sleeping ${secs} s until ${blogHour}:00 ${tz}.` : '[Wait] No wait needed.');
    console.log(secs);
    process.exit(0);
}
const blogDir = path.join(__dirname, '..', 'blog');
const files = fs.existsSync(blogDir) ? fs.readdirSync(blogDir) : [];
const dates = plan({ now, tz, blogHour, backfillDays, files });

// Explanation goes to stderr so stdout stays machine-readable.
const hhmm = `${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')}`;
console.error(`[Plan] It is ${local.today} ${hhmm} in ${tz}; posts start at ${blogHour}:00.`);
console.error(dates.length ? `[Plan] To generate: ${dates.join(' ')}` : '[Plan] Nothing to generate.');
if (process.argv.includes('--github-output')) {
    console.log(`dates=${dates.join(' ')}`);
    console.log(`due_day=${local.hour >= blogHour ? local.today : ''}`);
} else {
    console.log(dates.join(' '));
}
