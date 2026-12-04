#!/usr/bin/env node
/**
 * Scripture & The Way — which days need a post right now?
 *
 * Prints the dates (YYYY-MM-DD, oldest first, space-separated) that the daily
 * workflow should generate on this run, or nothing when there is no work:
 *
 *   - today, once it is BLOG_HOUR or later in BLOG_TZ and today has no post
 *   - any earlier day in the last BACKFILL_DAYS that has no post, at any hour
 *     (a day the scheduler skipped gets filled in by the next run)
 *
 * Days before the first post in blog/ are never filled, so a fresh fork does
 * not start with a week of back-dated posts.
 *
 * Usage:  node scripts/plan-dates.js [--force-today] [--self-test]
 *   --force-today   include today even before BLOG_HOUR (manual "Run workflow")
 * Env:    BLOG_TZ (America/New_York), BLOG_HOUR (6), BACKFILL_DAYS (7)
 */

const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;

function localDateAndHour(now, tz) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
    }).formatToParts(now);
    const get = type => parts.find(p => p.type === type).value;
    return { today: `${get('year')}-${get('month')}-${get('day')}`, hour: parseInt(get('hour'), 10) };
}

function shiftDay(dateStr, days) {
    return new Date(Date.parse(dateStr + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Pure planning function.
 * @param {object} o
 * @param {Date} o.now
 * @param {string} o.tz
 * @param {number} o.blogHour
 * @param {number} o.backfillDays
 * @param {boolean} o.forceToday
 * @param {string[]} o.files  filenames in blog/ ("YYYY-MM-DD[-n].json")
 * @returns {string[]} dates to generate, oldest first
 */
function plan({ now, tz, blogHour, backfillDays, forceToday, files }) {
    const posted = new Set(files.filter(f => /^\d{4}-\d{2}-\d{2}.*\.json$/.test(f)).map(f => f.slice(0, 10)));
    const { today, hour } = localDateAndHour(now, tz);
    const dates = [];

    if (posted.size > 0) {
        const first = [...posted].sort()[0];
        for (let back = backfillDays; back >= 1; back--) {
            const day = shiftDay(today, -back);
            if (day > first && !posted.has(day)) dates.push(day);
        }
    }
    if (!posted.has(today) && (forceToday || hour >= blogHour)) dates.push(today);
    return dates;
}

function selfTest() {
    const base = { tz: 'America/New_York', blogHour: 6, backfillDays: 7, forceToday: false };
    const range = (from, to) => {
        const out = [];
        for (let d = from; d <= to; d = shiftDay(d, 1)) out.push(`${d}.json`);
        return out;
    };
    const upTo = last => range('2026-11-01', last);
    const cases = [
        ['morning after 6, today missing',
            { now: '2026-12-05T11:07:00Z', files: upTo('2026-12-04') }, ['2026-12-05']],
        ['before 6, nothing missing',
            { now: '2026-12-05T09:07:00Z', files: upTo('2026-12-04') }, []],
        ['after 6, today already posted',
            { now: '2026-12-05T15:07:00Z', files: upTo('2026-12-05') }, []],
        ['the Dec 1 skip: 2:50 AM next day fills yesterday only',
            { now: '2026-12-02T07:50:00Z', files: upTo('2026-11-30') }, ['2026-12-01']],
        ['the Dec 1 skip: first run after 6 fills yesterday and today',
            { now: '2026-12-02T12:23:00Z', files: upTo('2026-11-30') }, ['2026-12-01', '2026-12-02']],
        ['gap in the middle plus today',
            { now: '2026-12-04T16:30:00Z', files: [...upTo('2026-12-01'), '2026-12-03.json'] }, ['2026-12-02', '2026-12-04']],
        ['7 PM Eastern is still the same day (UTC has rolled over)',
            { now: '2026-12-01T00:30:00Z', files: upTo('2026-11-29') }, ['2026-11-30']],
        ['long outage is capped at BACKFILL_DAYS plus today',
            { now: '2026-12-25T15:00:00Z', files: upTo('2026-12-01') },
            [...range('2026-12-18', '2026-12-24').map(f => f.slice(0, 10)), '2026-12-25']],
        ['empty blog/ never backfills',
            { now: '2026-12-05T15:00:00Z', files: [] }, ['2026-12-05']],
        ['days before the first post are not filled',
            { now: '2026-12-05T15:00:00Z', files: ['2026-12-04.json'] }, ['2026-12-05']],
        ['manual run before 6 includes today',
            { now: '2026-12-05T09:07:00Z', files: upTo('2026-12-04'), forceToday: true }, ['2026-12-05']],
        ['a second post on a day counts as that day posted',
            { now: '2026-12-05T09:07:00Z', files: [...upTo('2026-12-03'), '2026-12-04-1.json'] }, []],
        ['summer time: 10:07 UTC is 6:07 AM EDT',
            { now: '2026-07-15T10:07:00Z', files: range('2026-07-01', '2026-07-14') }, ['2026-07-15']],
        ['winter time: 10:07 UTC is 5:07 AM EST',
            { now: '2026-12-05T10:07:00Z', files: upTo('2026-12-04') }, []],
        ['fall-back day (Nov 1): 5:30 AM EST waits, 6:30 AM EST posts',
            { now: '2026-11-01T10:30:00Z', files: range('2026-10-20', '2026-10-31') }, []],
        ['fall-back day (Nov 1): 6:30 AM EST posts',
            { now: '2026-11-01T11:30:00Z', files: range('2026-10-20', '2026-10-31') }, ['2026-11-01']],
        ['other timezone and hour',
            { now: '2026-12-05T06:30:00Z', files: upTo('2026-12-04'), tz: 'Europe/Warsaw', blogHour: 7 }, ['2026-12-05']],
    ];
    let failed = 0;
    for (const [name, input, expected] of cases) {
        const got = plan({ ...base, ...input, now: new Date(input.now) });
        const ok = JSON.stringify(got) === JSON.stringify(expected);
        if (!ok) failed++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       expected ${JSON.stringify(expected)}\n       got      ${JSON.stringify(got)}`}`);
    }
    console.log(failed ? `${failed} of ${cases.length} cases FAILED` : `all ${cases.length} cases passed`);
    process.exit(failed ? 1 : 0);
}

if (process.argv.includes('--self-test')) selfTest();

const tz = process.env.BLOG_TZ || 'America/New_York';
const blogHour = parseInt(process.env.BLOG_HOUR || '6', 10);
const backfillDays = parseInt(process.env.BACKFILL_DAYS || '7', 10);
const blogDir = path.join(__dirname, '..', 'blog');
const files = fs.existsSync(blogDir) ? fs.readdirSync(blogDir) : [];
const now = new Date();
const { today, hour } = localDateAndHour(now, tz);
const dates = plan({ now, tz, blogHour, backfillDays, forceToday: process.argv.includes('--force-today'), files });

// Explanation goes to stderr so stdout stays machine-readable.
console.error(`[Plan] It is ${today} ${hour}:00 in ${tz}; posts start at ${blogHour}:00.`);
console.error(dates.length ? `[Plan] To generate: ${dates.join(' ')}` : '[Plan] Nothing to generate.');
console.log(dates.join(' '));
