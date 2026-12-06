// Prefix keys that are more than one app command.
import { agents, focused, hc, layout, notify, openOverlay, panes, run, spaces, } from 'herdr';
// tab / shift-tab: the shown tab's panes in order, wrapping.
export const cyclePane = (by) => {
    const f = focused();
    const list = panes().filter((p) => p.tab === f?.tab);
    if (list.length < 2) {
        return;
    }
    const i = Math.max(0, list.findIndex((p) => p.pane === f?.pane));
    const next = list[(i + by + list.length) % list.length];
    if (next) {
        run('pane.focus', { pane: next.pane });
    }
};
const hasSpacesView = (node) => {
    if (node?.content?.mod === 'tui' && node.content.props?.view === 'spaces') {
        return true;
    }
    return (node?.children ?? []).some((child) => hasSpacesView(child));
};
// prefix+w: the tui sidebar takes the keyboard through its nextCommand(); a
// layout without one gets the picker.
export const showSpaces = () => {
    if (!hasSpacesView(layout())) {
        run('mod.open', { name: 'picker' });
        return;
    }
    run('layout.show', { id: 'sidebar' });
    run('tui.navigate');
};
export const newWorktree = () => {
    const f = focused();
    if (!f?.space) {
        return;
    }
    openOverlay({
        mod: 'worktree',
        kind: 'dialog',
        width: 440,
        height: 260,
        props: {
            space: f.space,
            folder: f.cwd,
            action: 'new',
        },
    });
};
// prefix+o: the latest agent that's blocked or done.
export const openAttention = () => {
    const [best] = agents()
        .filter((a) => a.status === 'blocked' || a.status === 'done')
        .toSorted((a, b) => b.seq - a.seq);
    if (best) {
        run('agent.focus', { terminal: best.address });
    }
};
// The editor's tab makes the temp file and removes it however the editor
// ends: closing the tab hangs the shell up rather than exiting it.
const EDIT = 'f="$(mktemp "${TMPDIR:-/tmp}/herdr-scrollback.XXXXXX")" || exit 1; trap \'rm -f "$f"\' EXIT; trap exit HUP TERM INT; hc read "$1" --lines 100000 > "$f" && ${EDITOR:-vi} "$f"';
// prefix+e: the focused terminal's scrollback in $EDITOR, in a new tab.
export const editScrollback = () => {
    const term = focused()?.terminal;
    if (term) {
        run('tab.new', { argv: ['sh', '-c', EDIT, 'sh', term] });
    }
};
// A program in a terminal of its own, on the focused space's machine and in
// its folder, over the window. --rm and the dialog both end with the program.
export const openPopup = async (program) => {
    const f = focused();
    const machine = spaces().find((s) => s.id === f?.space)?.machine;
    const failed = (body) => {
        notify({
            title: `${program} did not start`,
            body,
            level: 'error',
        });
    };
    let r;
    try {
        r = await hc([
            'run',
            '--bg',
            '--json',
            '--no-parent',
            '--rm',
            ...(machine ? ['--on', machine] : []),
            ...(f?.cwd ? ['--cwd', f.cwd] : []),
            '--',
            program,
        ]);
    }
    catch (error) {
        failed(String(error));
        return;
    }
    let started = {};
    try {
        started = JSON.parse(r.stdout);
    }
    catch {
        // Not JSON: reported below with stderr.
    }
    if (!started.address) {
        failed(started.error?.message ?? r.stderr.trim());
        return;
    }
    openOverlay({
        kind: 'dialog',
        width: 0.8,
        height: 0.8,
        layout: {
            type: 'block',
            content: { terminal: started.address },
        },
    });
};
// cmd-shift-1..9: the focused pane to tab n of its space (bar order, settled
// tabs left out), split right there, and followed. No tab n: its own new tab,
// unless it is already alone. The target is found by id first, since taking
// the last pane out of a tab closes that tab and shifts the numbers.
// terminal.park finishes later than it returns, so each step waits for the
// last one to show in panes(); a terminal that gets no pane back is given a
// tab of its own, so a move never leaves it hidden.
const hasPane = (term) => panes().some((p) => p.terminal === term);
const until = async (cx, test, ms = 2000) => {
    for (let waited = 0; !test(); waited += 25) {
        if (waited >= ms) {
            return false;
        }
        await cx.sleep(25);
    }
    return true;
};
let moving = false;
// A new tab from terminal.keep is named after the terminal (t14): give it its number back.
// It goes last in its space, as a tab numbered past the end would be.
const keepInOwnTab = async (cx, term) => {
    run('terminal.keep', { terminal: term, place: 'tab' });
    if (await until(cx, () => hasPane(term))) {
        const tab = panes().find((p) => p.terminal === term)?.tab;
        const space = spaces().find((s) => s.tabs.some((t) => t.id === tab));
        if (tab) {
            run('tab.rename', { id: tab, name: '' });
            run('tab.move', { id: tab, index: space?.tabs.length ?? 1 });
        }
    }
};
export const movePaneToTab = async (cx, n) => {
    const f = focused();
    const term = f?.terminal;
    const space = spaces().find((s) => s.id === f?.space);
    if (!term || !space || moving) {
        return;
    }
    const from = space.tabs.find((t) => t.id === f.tab);
    const target = space.tabs.filter((t) => !t.settled)[n - 1];
    if (target?.id === f.tab) {
        return;
    }
    // No tab n (say tab 7 of 6): the pane goes to a new last tab. Alone in its
    // tab already, that is just its tab moved to the end.
    if (!target && (from?.panes ?? 1) < 2) {
        run('tab.move', { id: f.tab, index: space.tabs.length });
        return;
    }
    moving = true;
    try {
        run('terminal.park', { terminal: term });
        await until(cx, () => !hasPane(term));
        const anchor = target && panes().find((p) => p.tab === target.id && p.terminal !== term);
        if (anchor) {
            // keep places beside the focused pane: focus one in the target tab and wait for it.
            // The park is still settling in the core once its pane is gone: a keep
            // sent at once can be dropped, so wait a little and try twice.
            await cx.sleep(150);
            let placed = false;
            for (let attempt = 0; attempt < 2 && !placed; attempt++) {
                run('tab.select', { id: target.id });
                run('pane.focus', { pane: anchor.pane });
                await until(cx, () => focused()?.pane === anchor.pane, 1000);
                run('terminal.keep', { terminal: term, place: 'right' });
                placed = await until(cx, () => hasPane(term), 1200);
            }
            if (!placed) {
                await keepInOwnTab(cx, term);
            }
        }
        else {
            await keepInOwnTab(cx, term);
        }
        if (!hasPane(term)) {
            notify({ title: 'Pane move failed', body: `${term} is still running without a pane; ask to restore it.`, level: 'error' });
        }
    }
    finally {
        moving = false;
    }
};
