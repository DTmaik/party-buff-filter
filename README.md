# Party Buff Filter (Patch 31)
Cleans up the party window. **Priest and Mystic buffs and debuffs are always visible.** Every other buff belongs to a numbered preset that is either visible or hidden.
Only the display changes, your own buff bar and the real buffs are not touched.

## Install
Copy the folder into `mods/`, start the Toolbox, then type `/8 pbf on` in game. All presets start visible, hide what you do not need (`pbf preset`).
The mod starts off. All settings are saved right away, so it stays on after relogs and restarts.

## Commands (`/8`)
| Command | |
| --- | --- |
| `pbf` | show all commands |
| `pbf on` / `pbf off` | turn the mod on/off |
| `pbf preset` | list the presets: red **VISIBLE** = shown, green **HIDDEN** = filtered out |
| `pbf preset 1 3` | switch presets 1 and 3 between visible and hidden (any number at once) |
| `pbf preset off` / `on` | hide / show all presets |
| `pbf hide` | hide everything except Priest/Mystic buffs |
| `pbf show` | show all buffs again |
| `pbf hide <id>` / `pbf show <id>` | always hide/show a single buff, `pbf reset <id>` to undo |
| `pbf find <name>` | look up a buff id |
| `pbf scan` | list the buffs on your party members with their preset |
| `pbf debuffs` | also hide debuffs |
| `pbf status` | current settings |

## Presets
| # | Preset | Default |
| --- | --- | --- |
| 1 | Login/account buffs (Vanguard, Elite perks, XP/reputation/gold boosts) | visible |
| 2 | Scrolls, Nostrums, Crystalbinds, potions, food | visible |
| 3 | Brooch buffs | visible |
| 4 | Charms | visible |
| 5 | Kaia's Protection (incl. Elite) | visible |
| 6 | Class burst buffs: Deadly Gamble, In Cold Blood, Adrenaline Rush, Guardian Shout, Shadow Reaping, Bloodlust | visible |
| 7 | Everything else | visible |

## Notes
- All buff ids are bundled: `presets.js`, `login-buffs.js`, `categories.json`, `abnormalities.json`, `charms.json`. Nothing has to be seen in game first.
- The mod can only hide a buff when the game sends it. Buffs that were already on someone before the mod was loaded:
  - **Charms:** a party member may have to use/activate a new charm first, then the mod catches it and can hide it.
  - **Login buffs** (preset 1): they are removed right away, but showing them again can need a zone change.
  - Everything else comes back or is caught after a zone change.
- Hidden buffs come back with their remaining time when you make them visible again.
- `proxy reload party-buff-filter` keeps what the mod knows about the party.
- Auto update is off.
