// Copy mode that was left by going to another tab or pane, by terminal. It
// comes back, where it was, when that terminal has focus again. Module state
// is shared by the mod's copies: the popup parks it, the sidebar watches.
import { focused, panes, run } from 'herdr';
// terminal -> { saved, at, away }
export const parked = new Map();
export const popup = { open: false };
// A close with focus still on the terminal (Esc, a click beside the card)
// was a real exit: forgotten after this long.
const STAY_MS = 600;
// Called every 250ms by the sidebar.
export const tickParked = () => {
    if (parked.size === 0) {
        return;
    }
    const term = focused()?.terminal;
    const live = new Set(panes().map((p) => p.terminal));
    for (const [t, entry] of parked) {
        if (!live.has(t)) {
            parked.delete(t);
        }
        else if (term !== t) {
            entry.away = true;
        }
        else if (!entry.away) {
            if (Date.now() - entry.at > STAY_MS) {
                parked.delete(t);
                run('terminal.clear_selection', { terminal: t });
            }
        }
        else if (!popup.open) {
            run('mod.open', { name: 'tui' });
        }
    }
};
// The popup, opening: copy mode to pick up for the focused terminal, if any.
export const takeParked = () => {
    const term = focused()?.terminal;
    const entry = term ? parked.get(term) : undefined;
    if (!term || !entry?.away) {
        return undefined;
    }
    parked.delete(term);
    return entry.saved;
};
