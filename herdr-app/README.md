# herdr-app

The Herdr desktop app set up to feel like the herdr TUI: the `tui` layout,
mod and theme from [kryptamine/herdr-tui-mode](https://github.com/kryptamine/herdr-tui-mode)
(@ 49bcaf4), with local changes in `mods/tui`:

- `ctrl-a` prefix (`ctrl-a ctrl-a` sends a real `ctrl-a`, start of line)
- move the focused pane to tab N (`cmd-shift-N` on macOS, `alt-shift-N` on Linux);
  a tab past the end makes a new last tab (`actions.js`)
- move the active tab left/right (`ctrl-cmd-[` / `ctrl-cmd-]` on macOS,
  `ctrl-alt-[` / `ctrl-alt-]` on Linux), and drag a tab onto another to move it
  (`tabs.js`: the tab stops the bar's window drag)
- copy mode: vim counts (`5k`, `20G`), `f F t T ; ,`, `H M L`, `o`, `* #`, `%`,
  `Y` copies and stays, and copy mode comes back when you return to the terminal
  (`copy.js`, `resume.js`); word and paragraph motions read only nearby rows,
  so a held `w` keeps up in a long scrollback

The mod is the upstream JavaScript build edited in place; re-copying upstream
over it loses these changes.

## Install

```sh
cd ~/dotfiles && stow herdr-app
# keys differ per OS (cmd on macOS, alt on Linux, where Hyprland owns SUPER):
ln -sf ~/dotfiles/herdr-app/keys/macos.json ~/.config/herdr-app/keys.json   # macOS
ln -sf ~/dotfiles/herdr-app/keys/linux.json ~/.config/herdr-app/keys.json   # Linux
herdr-app do layout.switch --name tui
```

Herdr doesn't see edits made through a symlink. After editing here, make it
reload: `herdr-app do layout.switch --name tui` for the layout and theme, and
re-run the `ln -sf` above for keys.

Only the files here are linked; everything else in `~/.config/herdr-app` is
written by Herdr and stays out of the repo.
