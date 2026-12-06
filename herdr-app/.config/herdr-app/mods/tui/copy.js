// Copy mode: a vim-style cursor kept by the mod, shown as the terminal's
// selection. Keys change the state at once; sync.ts draws it.
import { h_flex, v_flex } from 'gpui-base';
import { focused, notify, panes, run, terminalRows } from 'herdr';
import { div } from 'gpui-kit';
import { hintLine } from "./hint.js";
import {} from "./colors.js";
import { select, selectAtCursor, shown } from "./sync.js";
import { parked } from "./resume.js";
import { MOVES, colAt, find, indexAt, isMotion, motion, rowText, rowWidth, sameSpan, span, step, toggleMode, } from "./logic.js";
const HINTS = [
    ['hjkl', 'move'],
    ['w b e  W B E', 'words'],
    ['{ }', 'paragraph'],
    ['0 $ g G', 'line/top/end'],
    ['f F t T ; ,', 'to char'],
    ['H M L', 'screen'],
    ['%', 'bracket'],
    ['5k 3w 20G', 'counts'],
    ['PgUp PgDn ^b ^f ^u ^d', 'pages'],
    ['v Space', 'select'],
    ['V', 'lines'],
    ['y Enter', 'copy'],
    ['Y', 'copy, stay'],
    ['o', 'other end'],
    ['/ ? n N * #', 'search'],
    ['q', 'quit'],
];
const MODE_NAMES = {
    normal: '',
    char: '-- VISUAL --',
    line: '-- V-LINE --',
};
const cellText = (c) => `L${String(c.row + 1)}:C${String(c.col + 1)}`;
// Rows a read gives at most.
const READ_ROWS = 128;
// Rows either side of the cursor a word or paragraph motion looks at.
const MOTION_ROWS = 512;
// Rows a word or paragraph motion reads first, on the side it moves to. Reading
// all MOTION_ROWS on every key made a held w/W fall behind key repeat in a long
// scrollback, so the view froze until the queued keys ran out.
const NEAR_ROWS = 16;
const BACKWARD = new Set(['b', 'B', '{']);
// Rows `from` up to `to` of the terminal, history and screen, as text.
const readRows = (term, from, to) => {
    const out = [];
    for (let r = from; r < to; r += READ_ROWS) {
        const read = terminalRows(term, r, Math.min(READ_ROWS, to - r));
        if (!read || read.rows.length === 0) {
            break;
        }
        out.push(...read.rows.map((row) => rowText(row.cells)));
    }
    return out;
};
const rowCount = (term) => terminalRows(term, 0, 0)?.total ?? 0;
// How often copy mode looks for its terminal losing focus or closing.
const WATCH_MS = 100;
export class CopyMode {
    state;
    shown;
    // The task copy mode lives in: actions wait and redraw through it.
    cx;
    // Set once the terminal is gone: a command to it would raise an error toast.
    gone = false;
    ended = false;
    // Keys act in order: one after a `y` waits for the copy.
    chain;
    ready;
    query = '';
    dir = 1;
    typing;
    // A vim count being typed ("12" before `k`), or ''.
    count = '';
    // After f/F/t/T, waiting for the character: { kind, n }.
    finding;
    // The last f/F/t/T and its character, for ; and ,.
    lastFind;
    note = '';
    term;
    exit;
    constructor(term, exit) {
        this.term = term;
        this.exit = exit;
        this.chain = new Promise((resolve) => {
            this.ready = resolve;
        });
    }
    // Read live, so a resize is followed. The alternate screen has no scroll:
    // then the rows are the screen.
    grid() {
        const rows = rowCount(this.term);
        const last = terminalRows(this.term, Math.max(0, rows - 1), 1)?.rows[0];
        const scroll = panes().find((p) => p.terminal === this.term)?.scroll;
        return {
            rows,
            cols: rowWidth(last?.cells ?? []),
            page: scroll ? scroll.len : rows,
        };
    }
    // Once copy mode ends, its task is gone and the selection cleared.
    show() {
        if (!this.state || this.ended) {
            return;
        }
        const target = span(this.state, this.grid());
        if (!this.shown || !sameSpan(this.shown, target)) {
            this.shown = target;
            select(this.term, target);
        }
        this.cx?.notify();
    }
    act(action) {
        const previous = this.chain;
        this.chain = (async () => {
            await previous;
            try {
                if (!this.state) {
                    return;
                }
                this.state = await action(this.state);
                this.show();
            }
            catch (error) {
                console.log('tui copy:', error);
            }
        })();
    }
    halfPage() {
        return Math.max(1, Math.floor(this.grid().page / 2));
    }
    move(s, direction, times = 1) {
        return {
            ...s,
            cursor: step(s.cursor, direction, times, this.grid()),
        };
    }
    // `n` times one motion, each from where the last one left the cursor.
    async repeat(s, n, fn) {
        let at = s;
        for (let i = 0; i < n; i++) {
            const next = await fn(at);
            if (next.cursor.row === at.cursor.row && next.cursor.col === at.cursor.col) {
                break;
            }
            at = next;
        }
        return at;
    }
    // f/F/t/T: to the nth `ch` on the cursor's line, right (f, t) or left (F,
    // T); t and T stop one short. Repeated by ; or , a t/T looks past the
    // character it is already beside, as vim does.
    findChar(s, kind, ch, n, again) {
        const forward = kind === 'f' || kind === 't';
        const till = kind === 't' || kind === 'T';
        const { row } = s.cursor;
        return goTo(s, this.onText(s.cursor, row, row + 1, (lines, at) => {
            const chars = [...(lines[0] ?? '')];
            const by = forward ? 1 : -1;
            let i = at.col + by * (till && again ? 2 : 1);
            let found = -1;
            for (let left = n; i >= 0 && i < chars.length; i += by) {
                if (chars[i] === ch && --left === 0) {
                    found = i;
                    break;
                }
            }
            return found < 0 ? undefined : { row: 0, col: till ? found - by : found };
        }));
    }
    // `5G` or `5g`: line 5, as the status line counts them.
    toLine(s, n) {
        const row = Math.min(Math.max(n - 1, 0), this.grid().rows - 1);
        return { ...s, cursor: { row, col: 0 } };
    }
    action(k, n = 1, counted = false) {
        switch (k) {
            case 'escape': {
                return (s) => {
                    if (s.mode === 'normal') {
                        this.leave();
                    }
                    return {
                        ...s,
                        mode: 'normal',
                    };
                };
            }
            case 'q': {
                return (s) => {
                    this.leave();
                    return s;
                };
            }
            case 'y':
            case 'enter': {
                return (s) => this.yank(s);
            }
            case 'Y': {
                return (s) => this.yank(s, true);
            }
            case 'o': {
                return (s) => (s.mode === 'normal' ? s : { ...s, anchor: s.cursor, cursor: s.anchor });
            }
            case 'H':
            case 'M':
            case 'L': {
                return (s) => this.screenRow(s, k, n);
            }
            case '%': {
                return (s) => this.bracket(s);
            }
            case '*':
            case '#': {
                return (s) => this.searchWord(s, k === '*' ? 1 : -1, n);
            }
            case 'v':
            case 'space': {
                return (s) => toggleMode(s, 'char');
            }
            case 'V': {
                return (s) => toggleMode(s, 'line');
            }
            case 'ctrl-u':
            case 'ctrl-d': {
                return (s) => this.move(s, k === 'ctrl-u' ? 'up' : 'down', this.halfPage() * n);
            }
            case ';':
            case ',': {
                const last = this.lastFind;
                if (!last) {
                    return undefined;
                }
                const flip = { f: 'F', F: 'f', t: 'T', T: 't' };
                const kind = k === ';' ? last.kind : flip[last.kind];
                return (s) => this.findChar(s, kind, last.ch, n, true);
            }
            case 'n':
            case 'N': {
                return (s) => this.repeat(s, n, (at) => this.search(at, k === 'n' ? this.dir : this.reverse()));
            }
        }
        const direction = MOVES[k];
        if (direction) {
            if (counted && (k === 'g' || k === 'G')) {
                return (s) => this.toLine(s, n);
            }
            return (s) => this.move(s, direction, n);
        }
        if (isMotion(k)) {
            return (s) => this.repeat(s, n, (at) => this.textMotion(at, k));
        }
        return undefined;
    }
    reverse() {
        return this.dir > 0 ? -1 : 1;
    }
    // Runs once however copy mode ends, a key or the popup closing; a `y` has
    // copied by then.
    end() {
        if (this.ended) {
            return;
        }
        this.ended = true;
        if (!this.gone) {
            run('terminal.clear_selection', { terminal: this.term });
        }
    }
    leave() {
        parked.delete(this.term);
        this.end();
        this.exit();
    }
    // Keys go to the popup, not to a terminal: once focus leaves this one, or it
    // closes, copy mode would act out of sight.
    async watch(cx) {
        while (!this.ended && focused()?.terminal === this.term) {
            await cx.sleep(WATCH_MS);
        }
        // Already over (q, y, or parked for the prefix): nothing left to do.
        if (this.ended) {
            return;
        }
        this.gone = panes().every((p) => p.terminal !== this.term);
        if (this.gone) {
            this.leave();
            return;
        }
        // Focus went elsewhere: keep copy mode for when it comes back.
        this.park();
        this.exit();
    }
    // Copies what the app shows, so wait for it to catch up with the keys.
    // Y copies and stays: the selection ends, the cursor stays where it was.
    async yank(s, stay = false) {
        if (s.mode !== 'normal') {
            if (this.cx && this.shown) {
                await shown(this.cx, this.term, this.shown);
            }
            run('terminal.copy');
            const { start, end } = span(s, this.grid());
            const lines = Math.abs(end.row - start.row) + 1;
            notify({
                title: 'Copied to clipboard',
                body: lines === 1 ? '1 line' : `${String(lines)} lines`,
                level: 'success',
            });
        }
        if (stay) {
            return { ...s, mode: 'normal', anchor: s.cursor };
        }
        this.leave();
        return s;
    }
    // H, M, L: the top, middle or bottom row on screen (5H: 5th from the top).
    screenRow(s, k, n) {
        const grid = this.grid();
        const scroll = panes().find((p) => p.terminal === this.term)?.scroll;
        const top = scroll ? scroll.offset : 0;
        const len = scroll ? scroll.len : grid.rows;
        const bottom = Math.min(top + len, grid.rows) - 1;
        const row = k === 'H' ? top + n - 1 : k === 'L' ? bottom - (n - 1) : top + Math.floor((bottom - top) / 2);
        return { ...s, cursor: { row: Math.min(Math.max(row, top), bottom), col: 0 } };
    }
    // %: from the first bracket at or after the cursor on its line to its match.
    bracket(s) {
        const { row } = s.cursor;
        const from = Math.max(0, row - MOTION_ROWS);
        const to = Math.min(rowCount(this.term), row + MOTION_ROWS + 1);
        return goTo(s, this.onText(s.cursor, from, to, (lines, at) => {
            const PAIRS = { '(': [')', 1], '[': [']', 1], '{': ['}', 1], ')': ['(', -1], ']': ['[', -1], '}': ['{', -1] };
            const line = [...(lines[at.row] ?? '')];
            let c = at.col;
            while (c < line.length && !PAIRS[line[c]]) {
                c++;
            }
            const open = line[c];
            if (!open) {
                return undefined;
            }
            const [close, by] = PAIRS[open];
            let depth = 0;
            for (let r = at.row, chars = line; r >= 0 && r < lines.length; r += by) {
                if (r !== at.row) {
                    chars = [...lines[r]];
                    c = by > 0 ? 0 : chars.length - 1;
                }
                for (; c >= 0 && c < chars.length; c += by) {
                    if (chars[c] === open) {
                        depth++;
                    }
                    else if (chars[c] === close && --depth === 0) {
                        return { row: r, col: c };
                    }
                }
            }
            return undefined;
        }));
    }
    // * and #: the word under the cursor becomes the search, forward or back.
    searchWord(s, dir, n) {
        const { row } = s.cursor;
        let start;
        const word = this.onText(s.cursor, row, row + 1, (lines, at) => {
            const chars = [...(lines[0] ?? '')];
            const isWord = (ch) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
            let a = at.col;
            while (a < chars.length && !isWord(chars[a])) {
                a++;
            }
            let b = a;
            while (a > 0 && isWord(chars[a - 1])) {
                a--;
            }
            while (isWord(chars[b])) {
                b++;
            }
            if (a >= b) {
                return undefined;
            }
            start = chars.slice(a, b).join('');
            return { row: 0, col: dir > 0 ? b - 1 : a };
        });
        if (!word || !start) {
            return s;
        }
        this.query = start;
        this.dir = dir;
        return this.repeat(goTo(s, word), n, (at) => this.search(at, dir));
    }
    // Only the rows on the motion's side of the cursor: a few, then more if it
    // runs to the edge of those.
    textMotion(s, kind) {
        const total = rowCount(this.term);
        const back = BACKWARD.has(kind);
        const { row } = s.cursor;
        for (const reach of [NEAR_ROWS, MOTION_ROWS]) {
            const from = back ? Math.max(0, row - reach) : row;
            const to = back ? row + 1 : Math.min(total, row + reach + 1);
            const hit = this.onText(s.cursor, from, to, (lines, at) => motion(lines, at, kind));
            const cut = back ? from > 0 && hit?.row === from : to < total && hit?.row === to - 1;
            if (!cut || reach === MOTION_ROWS) {
                return goTo(s, hit);
            }
        }
        return s;
    }
    search(s, dir) {
        const { query } = this;
        if (!query) {
            return s;
        }
        const hit = this.onText(s.cursor, 0, rowCount(this.term), (lines, at) => find(lines, at, query, dir));
        this.note = hit ? '' : `not found: ${query}`;
        return goTo(s, hit);
    }
    typeQuery(e, k, typing) {
        if (k === 'escape') {
            this.typing = undefined;
            return;
        }
        if (k === 'enter') {
            this.query = typing.text;
            this.dir = typing.dir;
            this.typing = undefined;
            this.act((s) => this.search(s, this.dir));
            return;
        }
        if (k === 'backspace') {
            typing.text = typing.text.slice(0, -1);
            return;
        }
        if (e.key_char && !e.modifiers.control && !e.modifiers.platform) {
            typing.text += e.key_char;
        }
    }
    // A motion or search over rows `from` up to `to`, from and to app cells.
    // A column counts code points in the text, not cells, so it is converted.
    onText(at, from, to, fn) {
        const rows = readRows(this.term, from, to);
        const here = rows[at.row - from];
        if (!here) {
            return undefined;
        }
        const hit = fn(rows.map((r) => r.text), {
            row: at.row - from,
            col: indexAt(here, at.col),
        });
        const there = hit && rows[hit.row];
        return (hit &&
            there && {
            row: hit.row + from,
            col: colAt(there, hit.col),
        });
    }
    statusLeft(t) {
        const { typing } = this;
        if (typing) {
            return h_flex()
                .child(div()
                .text_color(t.accent)
                .child(typing.dir > 0 ? '/' : '?'))
                .child(div().text_color(t.foreground).child(typing.text))
                .child(div().w(7).h(15).bg(t.accent));
        }
        if (this.note) {
            return div().text_color(t.blocked).child(this.note);
        }
        return div()
            .text_color(t.accent)
            .font_bold()
            .child(this.state ? MODE_NAMES[this.state.mode] : '');
    }
    // Vim's last line: the mode or the query being typed, and where the cursor is.
    status(t) {
        const at = this.state?.cursor;
        return h_flex()
            .h(20)
            .px(10)
            .gap(16)
            .items_center()
            .border_t_1()
            .border_color(t.border)
            .child(this.statusLeft(t))
            .child(div().flex_1())
            .when(Boolean(this.count) || Boolean(this.finding), (el) => el.child(div().text_color(t.accent).font_bold().child(this.finding ? `${this.finding.n > 1 ? String(this.finding.n) : ''}${this.finding.kind}` : this.count)))
            .when(Boolean(this.query) && !this.typing, (el) => el.child(div()
            .text_color(t.dim)
            .child(`${this.dir > 0 ? '/' : '?'}${this.query}`)))
            .when(Boolean(at), (el) => el.child(div()
            .text_color(t.muted)
            .child(at ? cellText(at) : '')));
    }
    start(cx, resume) {
        if (resume) {
            cx.spawn(async (cx) => {
                this.cx = cx;
                this.state = resume.state;
                this.query = resume.query;
                this.dir = resume.dir;
                this.lastFind = resume.lastFind;
                this.shown = undefined;
                this.ready?.();
                this.show();
                cx.notify();
                await this.watch(cx);
            });
            return;
        }
        cx.spawn(async (cx) => {
            const at = rowCount(this.term) > 0 ? await selectAtCursor(cx, this.term) : undefined;
            if (!at) {
                console.log('tui copy: no terminal view or cursor', this.term);
                this.leave();
                return;
            }
            this.cx = cx;
            this.shown = {
                start: at,
                end: at,
            };
            this.state = {
                mode: 'normal',
                anchor: at,
                cursor: at,
            };
            this.ready?.();
            cx.notify();
            await this.watch(cx);
        });
    }
    // The app closes a popup on Esc without asking the mod: leave no selection
    // behind.
    onClosed() {
        this.park();
    }
    // Stops without clearing the selection, and keeps where copy mode was.
    park() {
        if (this.ended || this.gone || !this.state) {
            this.end();
            return;
        }
        this.ended = true;
        parked.set(this.term, {
            saved: { state: this.state, query: this.query, dir: this.dir, lastFind: this.lastFind },
            at: Date.now(),
            away: false,
        });
    }
    key(e, k) {
        if (this.typing) {
            this.typeQuery(e, k, this.typing);
            return;
        }
        if (this.finding) {
            const { kind, n } = this.finding;
            this.finding = undefined;
            const ch = k === 'space' ? ' ' : e.key_char;
            if (k === 'escape' || !ch || e.modifiers?.control || e.modifiers?.platform) {
                return;
            }
            this.lastFind = { kind, ch };
            this.note = '';
            this.act((s) => this.findChar(s, kind, ch, n, false));
            return;
        }
        // Synchronous, so the query's first letters don't race the chain.
        // Digits build a count; 0 alone is still the start of the line.
        if (/^[1-9]$/.test(k) || (k === '0' && this.count)) {
            this.count = (this.count + k).slice(-6);
            return;
        }
        const counted = Boolean(this.count);
        const n = counted ? Number(this.count) : 1;
        this.count = '';
        if (counted && k === 'escape') {
            return;
        }
        if (k === 'f' || k === 'F' || k === 't' || k === 'T') {
            this.finding = { kind: k, n };
            return;
        }
        if (k === '/' || k === '?') {
            this.typing = {
                dir: k === '/' ? 1 : -1,
                text: '',
            };
            return;
        }
        const action = this.action(k, n, counted);
        if (!action) {
            return;
        }
        this.note = '';
        this.act(action);
    }
    body(t) {
        return v_flex().child(hintLine(t, HINTS)).child(this.status(t));
    }
}
const goTo = (s, to) => to
    ? {
        ...s,
        cursor: to,
    }
    : s;
