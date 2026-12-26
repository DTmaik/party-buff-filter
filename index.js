"use strict";
// Party Buff Filter: choose which buffs are shown in the party window.
// Only the display of your party / raid changes, the real buffs are not touched.
// "pbf own" hides your own login buffs in your buff bar, only those.

const fs = require("fs");
const path = require("path");
const { BASE, PRESETS } = require("./presets");
const LOGIN_BUFFS = new Set(require("./login-buffs"));
const ABNORMALS = require("./abnormalities.json"); // { "id": ["Name", isBuff (1/0)] }
const CHARMS = require("./charms.json");           // { "id": "Name" }

const BASE_SET = new Set([...BASE.priest, ...BASE.mystic]);
const PRESET_NUM = Object.fromEntries(PRESETS.map((p, i) => [p.key, i + 1]));
const CATEGORY_OF = new Map(); // abnormality id -> preset key (first preset in the list wins)
for (const preset of PRESETS) {
	for (const id of preset.ids || []) {
		if (!CATEGORY_OF.has(id)) CATEGORY_OF.set(id, preset.key);
	}
}

const INFINITE = 0x7fff0000; // durations at/above this (or <= 0) have no timer
const MAX_FIND = 15;
const SWEEP_DELAY = 1000;    // ms after a new party list
const SWEEP_STEP = 50;       // ms between two members (up to 84 packets each)

const yellow = text => `<font color="#ffdd55">${text}</font>`;
const grey = text => `<font color="#aaaaaa">${text}</font>`;
const red = text => `<font color="#ff7777">${text}</font>`;
const green = text => `<font color="#77ff77">${text}</font>`;
const onOff = value => (value ? green("ON") : red("OFF"));
const vis = shown => (shown ? red("VISIBLE") : green("HIDDEN")); // shown in the window / filtered out

module.exports = function PartyBuffFilter(mod) {
	const { command } = mod;
	const cfg = mod.settings;

	// Lists of buffs: id -> { ev (the packet), at (time), hidden, enabled (charms) }
	const members = new Map();                     // "serverId:playerId" -> party member with the lists "buffs" and "charms"
	const me = { name: "you", own: new Map() };    // your own login buffs
	let sweepTimer = null;
	let scanning = false;
	let scanSeen = new Set();
	let debugLog = false;

	// A member's name stays null until a packet says that they are in the party
	function memberOf({ serverId, playerId }) {
		const key = `${serverId}:${playerId}`;
		if (!members.has(key)) members.set(key, { serverId, playerId, name: null, swept: false, buffs: new Map(), charms: new Map() });
		return members.get(key);
	}
	const nameOf = who => who.name || `player ${who.playerId}`;
	const say = (...lines) => lines.forEach(line => command.message(line)); // the chat cuts off long messages: line by line

	// Fills in what is missing (new presets, new settings) and cleans the id lists
	function checkSettings() {
		const ids = list => [...new Set((list || []).map(Number).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
		const old = cfg.presets || {};
		cfg.whitelist = ids(cfg.whitelist);
		cfg.blacklist = ids(cfg.blacklist);
		cfg.presets = Object.fromEntries(PRESETS.map(p => [p.key, typeof old[p.key] === "boolean" ? old[p.key] : !!p.default]));
		cfg.hideOwnLogin = !!cfg.hideOwnLogin;
	}
	checkSettings();

	// ------------------------------------------------------------------ filter
	// "base" (Priest/Mystic), a preset key, "debuff" or "unknown"
	function categoryOf(id) {
		if (BASE_SET.has(id)) return "base";
		if (CHARMS[id]) return "charms";
		if (CATEGORY_OF.has(id)) return CATEGORY_OF.get(id);
		if (!ABNORMALS[id]) return "unknown";
		return ABNORMALS[id][1] === 1 ? "other" : "debuff";
	}

	function shouldHide(id, category = categoryOf(id)) {
		if (!cfg.enabled) return false;
		if (cfg.blacklist.includes(id)) return true;
		if (cfg.whitelist.includes(id)) return false;
		if (category === "debuff") return !!cfg.hideDebuffs;
		return cfg.presets[category] === false; // base and unknown are no presets: always shown
	}

	const target = ({ serverId, playerId, id }) => ({ serverId, playerId, id });
	const KINDS = {
		buffs: {
			hides: id => shouldHide(id),
			add: ({ ev }) => mod.send("S_PARTY_MEMBER_ABNORMAL_ADD", "*", ev),
			remove: ev => mod.send("S_PARTY_MEMBER_ABNORMAL_DEL", "*", target(ev))
		},
		charms: {
			hides: id => shouldHide(id, "charms"),
			add: ({ ev, enabled }) => {
				mod.send("S_PARTY_MEMBER_CHARM_ADD", "*", ev);
				if (enabled) mod.send("S_PARTY_MEMBER_CHARM_ENABLE", "*", target(ev));
			},
			remove: ev => mod.send("S_PARTY_MEMBER_CHARM_DEL", "*", target(ev))
		},
		own: {
			hides: () => !!cfg.enabled && cfg.hideOwnLogin,
			add: ({ ev }) => mod.send("S_ABNORMALITY_BEGIN", "*", { source: 0n, ...ev }),
			remove: ev => mod.send("S_ABNORMALITY_END", "*", { target: ev.target, id: ev.id })
		}
	};

	// The server sent a buff: remember it. Returns true when it has to be hidden
	function arrived(kind, who, ev) {
		const old = who[kind].get(ev.id);
		const hidden = KINDS[kind].hides(ev.id);
		who[kind].set(ev.id, { ev: { ...(old && old.ev), ...ev, duration: Number(ev.duration) }, at: Date.now(), hidden, enabled: !!old && old.enabled });

		if (scanning && !scanSeen.has(kind + ev.id)) {
			scanSeen.add(kind + ev.id);
			say(`[scan] ${nameOf(who)}: ${describe(kind, ev.id, hidden)}`);
		}
		debug(() => `${kind} ${nameOf(who)} ${label(ev.id)} dur=${ev.duration} -> ${hidden ? "HIDDEN" : "visible"}`);
		return hidden;
	}

	// Shows / hides what we know so that it fits the settings
	function applyTo(kind, list, counts) {
		const now = Date.now();
		for (const [id, entry] of list) {
			const hide = KINDS[kind].hides(id);
			if (hide === entry.hidden) continue;
			if (hide) {
				KINDS[kind].remove(entry.ev);
				counts.removed++;
			} else {
				const { ev } = entry;
				if (ev.duration > 0 && ev.duration < INFINITE) {
					ev.duration -= now - entry.at;
					if (ev.duration <= 500) { // already ran out while hidden
						list.delete(id);
						continue;
					}
				}
				entry.at = now;
				KINDS[kind].add(entry);
				counts.shown++;
			}
			entry.hidden = hide;
		}
	}

	function applyFilter() {
		const counts = { shown: 0, removed: 0 };
		for (const member of members.values()) {
			applyTo("buffs", member.buffs, counts);
			applyTo("charms", member.charms, counts);
		}
		applyTo("own", me.own, counts);
		return counts;
	}

	// ------------------------------------------------------------------- sweep
	// Login buffs (and ids from "pbf hide <id>") are often sent only once, e.g. before the mod was loaded, so we
	// never saw them. Remove them from each member's row anyway: the client ignores it if the buff isn't there.
	function sweepNext() {
		sweepTimer = null;
		const member = [...members.values()].find(m => m.name && !m.swept);
		if (!cfg.enabled || !member) return;
		member.swept = true;
		for (const id of new Set([...LOGIN_BUFFS, ...cfg.blacklist])) {
			const kind = CHARMS[id] ? "charms" : "buffs";
			const entry = member[kind].get(id);
			if (!KINDS[kind].hides(id) || (entry && entry.hidden)) continue;
			KINDS[kind].remove({ ...member, id });
			if (entry) entry.hidden = true;
		}
		sweepTimer = mod.setTimeout(sweepNext, SWEEP_STEP);
	}

	function sweepSoon() {
		if (sweepTimer) mod.clearTimeout(sweepTimer);
		sweepTimer = mod.setTimeout(sweepNext, SWEEP_DELAY);
	}

	// Learns party members from any packet with serverId/playerId (after a reload S_PARTY_MEMBER_LIST was already sent)
	function seeMember(ev) {
		const member = memberOf(ev);
		member.name = ev.name || nameOf(member);
		if (!member.swept && !sweepTimer) sweepSoon();
		return member;
	}

	// ------------------------------------------------------------------- hooks
	// return false = the game never gets the packet, return true = it gets the changed one
	function hook(name, cb, version = "*") {
		try {
			mod.hook(name, version, { order: 100 }, cb);
		} catch (e) {
			mod.warn(`Could not hook ${name}: ${e.message}`);
		}
	}

	for (const name of ["S_PARTY_MEMBER_ABNORMAL_ADD", "S_PARTY_MEMBER_ABNORMAL_REFRESH"]) {
		hook(name, ev => { if (arrived("buffs", memberOf(ev), ev)) return false; });
	}
	hook("S_PARTY_MEMBER_ABNORMAL_DEL", ev => { memberOf(ev).buffs.delete(ev.id); });
	hook("S_PARTY_MEMBER_ABNORMAL_CLEAR", ev => { memberOf(ev).buffs.clear(); });

	hook("S_PARTY_MEMBER_CHARM_ADD", ev => { if (arrived("charms", memberOf(ev), ev)) return false; });
	hook("S_PARTY_MEMBER_CHARM_DEL", ev => { memberOf(ev).charms.delete(ev.id); });
	hook("S_PARTY_MEMBER_CHARM_ENABLE", ev => {
		const entry = memberOf(ev).charms.get(ev.id);
		if (entry) entry.enabled = true;
		// also for charms we never saw added: otherwise the icon pops up again
		if (KINDS.charms.hides(ev.id)) return false;
	});

	hook("S_PARTY_MEMBER_CHARM_RESET", ev => {
		const { serverId, playerId, charms = [] } = ev, member = memberOf(ev);
		member.charms.clear();
		ev.charms = charms.filter(c => !arrived("charms", member, { serverId, playerId, id: c.charmId, duration: c.duration, status: c.status }));
		if (ev.charms.length !== charms.length) return true;
	});

	// Everything one member has, sent when you join a party and for members that are far away
	hook("S_PARTY_MEMBER_BUFF_UPDATE", ev => {
		const { serverId, playerId, abnormals = [], conditions = [] } = ev, member = seeMember(ev);
		member.buffs.clear();
		member.charms.clear();
		ev.abnormals = abnormals.filter(a => !arrived("buffs", member, { serverId, playerId, ...a }));
		ev.conditions = conditions.filter(c => !arrived("charms", member, { serverId, playerId, ...c }));
		if (ev.abnormals.length !== abnormals.length || ev.conditions.length !== conditions.length) return true;
	});

	hook("S_PARTY_MEMBER_LIST", ev => {
		// a new list (join, zone change) can come with fresh login buffs: clean every row again
		for (const member of members.values()) member.swept = false;
		for (const m of ev.members || []) seeMember(m);
		sweepSoon();
	});
	hook("S_PARTY_MEMBER_STAT_UPDATE", ev => { seeMember(ev); });
	hook("S_LEAVE_PARTY_MEMBER", ev => { members.delete(`${ev.serverId}:${ev.playerId}`); });

	// your own login buffs
	for (const name of ["S_ABNORMALITY_BEGIN", "S_ABNORMALITY_REFRESH"]) {
		hook(name, ev => { if (LOGIN_BUFFS.has(ev.id) && mod.game.me.is(ev.target) && arrived("own", me, ev)) return false; });
	}
	hook("S_ABNORMALITY_END", ev => { if (mod.game.me.is(ev.target)) me.own.delete(ev.id); });

	hook("S_LEAVE_PARTY", () => { members.clear(); }, "raw");
	for (const name of ["S_LOGIN", "S_RETURN_TO_LOBBY"]) hook(name, () => { members.clear(); me.own.clear(); }, "raw");

	// ---------------------------------------------------------------- commands
	function label(id) {
		const name = CHARMS[id] || (ABNORMALS[id] && ABNORMALS[id][0]);
		return name ? `${id} (${name})` : `${id}`;
	}

	function categoryLabel(category) {
		if (category === "base") return "Priest/Mystic (always shown)";
		if (category === "debuff") return "debuff (always shown)";
		if (category === "unknown") return "unknown (always shown)";
		return `preset ${PRESET_NUM[category]} ${category}`;
	}

	function describe(kind, id, hidden) {
		return `${kind === "charms" ? "charm " : ""}${yellow(label(id))} - ${kind === "own" ? "login buff" : categoryLabel(categoryOf(id))}, ${vis(!hidden)}`;
	}

	function debug(text) {
		if (!debugLog) return;
		try {
			fs.appendFileSync(path.join(__dirname, "debug.log"), `${new Date().toISOString()} ${text()}\n`);
		} catch (e) { /* ignore */ }
	}

	// A setting was changed: save it, update the window and say what happened
	function changed(text, hint = false) {
		checkSettings();
		mod.saveSettings(); // Toolbox also saves on exit; right away keeps it even after a crash
		const { shown, removed } = applyFilter();
		for (const member of members.values()) member.swept = false;
		if (sweepTimer) mod.clearTimeout(sweepTimer);
		sweepNext();
		say(`${text}${shown || removed ? ` ${grey(`(${shown} shown again, ${removed} removed)`)}` : ""}`);
		if (hint) say(grey("Buffs the mod never received (they were already there before it was loaded) only come back after a zone change."));
	}
	const offHint = () => (cfg.enabled ? "" : ' - the mod is OFF, turn it on with "pbf on"');

	function status() {
		const hidden = PRESETS.filter(p => !cfg.presets[p.key]).map(p => `${PRESET_NUM[p.key]} ${p.key}`).join(", ") || "none";
		say(`Party Buff Filter ${onOff(cfg.enabled)} | hidden presets: ${green(hidden)}` +
			` | always shown ids: ${cfg.whitelist.length} | always hidden ids: ${cfg.blacklist.length}` +
			` | hide debuffs: ${onOff(cfg.hideDebuffs)} | your own login buffs: ${vis(!cfg.hideOwnLogin)}`);
	}

	function presetList() {
		say(`${yellow("Presets")} (red VISIBLE = shown, green HIDDEN = filtered out; Priest/Mystic buffs and debuffs are always visible)`,
			...PRESETS.map(p => `${yellow(PRESET_NUM[p.key])} ${p.name}${p.ids ? ` (${p.ids.length})` : ""} ${vis(cfg.presets[p.key])}`),
			'Toggle: "pbf preset 1 3" | hide all: "pbf preset off" | show all: "pbf preset on"');
	}

	function setAllPresets(value) {
		for (const p of PRESETS) cfg.presets[p.key] = value;
	}

	// "pbf show / hide / reset <id ...>": puts the ids on one list (or none) and takes them off the other
	function setIds(args, list, text) {
		const ids = args.map(Number).filter(n => Number.isInteger(n) && n > 0);
		const bad = args.filter(a => !ids.includes(Number(a)));
		if (bad.length) say(`${red("Not an id:")} ${bad.join(", ")} - use "pbf find &lt;name&gt;" to get the id.`);
		if (!ids.length) return;
		for (const key of ["whitelist", "blacklist"]) cfg[key] = cfg[key].filter(id => !ids.includes(id)).concat(key === list ? ids : []);
		changed(`${text}: ${yellow(ids.map(label).join(", "))}`);
	}

	// Everything currently known on the party rows, member by member
	function listCurrent() {
		const known = [...members.values()].filter(m => m.buffs.size || m.charms.size);
		if (!known.length) {
			say([...members.values()].some(m => m.name)
				? "No party buffs recorded yet. They are recorded when the server sends them (new casts, zone change)."
				: "You are not in a party (or the party list was not received yet).");
		}
		for (const member of known) {
			const lines = [];
			for (const kind of ["buffs", "charms"]) {
				for (const [id, entry] of member[kind]) {
					lines.push(`  ${describe(kind, id, entry.hidden)}`);
					scanSeen.add(kind + id);
				}
			}
			say(`[scan] ${nameOf(member)} (${lines.length}):`, ...lines);
		}
	}

	function help() {
		say(`${yellow("Party Buff Filter")} is ${onOff(cfg.enabled)} - commands:`,
			"pbf on / pbf off - turn the mod on/off (saved)",
			"pbf preset - list the numbered presets (visible / hidden)",
			"pbf preset 1 3 - switch presets 1 and 3 between visible and hidden (several at once)",
			"pbf preset off / pbf preset on - hide / show all presets",
			"pbf hide - hide all buffs except Priest/Mystic buffs (all presets off)",
			"pbf show - show all buffs again (all presets on)",
			"pbf hide &lt;id ...&gt; / pbf show &lt;id ...&gt; - always hide / always show single buffs",
			"pbf reset &lt;id ...&gt; - remove single buffs from those lists",
			"pbf own - hide / show your own login buffs (in your buff bar, all your other buffs stay)",
			"pbf status / pbf list - current settings");
	}

	command.add("pbf", {
		$none: help,
		$default: help,
		help,
		status,
		on() {
			cfg.enabled = true;
			changed(`Party Buff Filter ${onOff(true)}`);
		},
		off() {
			cfg.enabled = false;
			changed(`Party Buff Filter ${onOff(false)}`, true);
		},
		own() {
			cfg.hideOwnLogin = !cfg.hideOwnLogin;
			changed(`Your own login buffs ${vis(!cfg.hideOwnLogin)}${offHint()}`);
		},
		preset(...args) {
			if (!args.length) return presetList();
			const all = String(args[0]).toLowerCase();
			if (all === "off" || all === "on") {
				setAllPresets(all === "on");
				return changed(`All presets ${vis(all === "on")}`, all === "on");
			}

			const find = arg => PRESETS.find((p, i) => Number(arg) === i + 1 || p.key === String(arg).toLowerCase());
			const bad = args.filter(arg => !find(arg));
			const toggled = [...new Set(args.map(find).filter(Boolean))];
			if (bad.length) say(`${red("Unknown preset:")} ${bad.join(", ")} - use 1-${PRESETS.length}, see "pbf preset".`);
			if (!toggled.length) return;
			for (const p of toggled) cfg.presets[p.key] = !cfg.presets[p.key];
			changed(toggled.map(p => `Preset ${PRESET_NUM[p.key]} (${p.key}) ${vis(cfg.presets[p.key])}`).join(", ") + offHint());
		},
		show(...args) {
			if (args.length) return setIds(args, "whitelist", "Always shown");
			setAllPresets(true);
			changed("All buffs are shown again (all presets ON).", true);
		},
		hide(...args) {
			if (args.length) return setIds(args, "blacklist", "Always hidden");
			setAllPresets(false);
			cfg.enabled = true;
			changed("All buffs hidden except Priest/Mystic buffs (debuffs stay visible).");
		},
		reset(...args) { setIds(args, null, "Removed from lists"); },
		list() {
			const names = ids => ids.map(label).join(", ") || "-";
			status();
			say(`Always shown: ${names(cfg.whitelist)}`, `Always hidden: ${names(cfg.blacklist)}`);
		},
		find(...args) {
			const query = args.join(" ").trim().toLowerCase();
			if (!query) return say("Usage: pbf find &lt;name&gt;, e.g. pbf find nostrum");
			const hits = [...Object.entries(ABNORMALS).map(([id, e]) => [id, e[0]]), ...Object.entries(CHARMS)]
				.filter(([, name]) => name.toLowerCase().includes(query));
			if (!hits.length) return say(`Nothing found for "${query}".`);
			say(...hits.slice(0, MAX_FIND).map(([id, name]) => `${yellow(id)} ${name} - ${categoryLabel(categoryOf(+id))}`));
			if (hits.length > MAX_FIND) say(`... ${hits.length - MAX_FIND} more, be more specific.`);
		},
		scan() {
			scanning = !scanning;
			scanSeen = new Set();
			say(`Scan ${onOff(scanning)}${scanning ? " - new buffs in the party window are printed once per id." : ""}`);
			if (scanning) listCurrent();
		},
		debuffs() {
			cfg.hideDebuffs = !cfg.hideDebuffs;
			changed(`Hide debuffs: ${onOff(cfg.hideDebuffs)}`);
		},
		debug() {
			debugLog = !debugLog;
			say(`Debug log ${onOff(debugLog)}${debugLog ? " - every party buff/charm packet is written to debug.log in the mod folder." : ""}`);
			debug(() => `--- debug on | members: ${[...members.values()].map(nameOf).join(", ") || "-"}`);
		}
	});

	// ------------------------------------------------------------- hot reload
	// Loaded while you are in game: take over your own login buffs from tera-game-state
	try { mod.game.initialize("me.abnormalities"); } catch (e) { /* older tera-game-state */ }
	if (mod.game.isIngame) {
		for (const { id, remaining, stacks } of Object.values(mod.game.me.abnormalities || {})) {
			if (!LOGIN_BUFFS.has(id) || !(remaining > 0)) continue;
			me.own.set(id, { ev: { target: mod.game.me.gameId, id, duration: Number(remaining), unk: 0, stacks }, at: Date.now(), hidden: false });
		}
		applyFilter();
	}

	// "proxy reload party-buff-filter" calls saveState() on the old instance, unloads it and
	// hands the state to loadState() of the new one, so known buffs survive a reload.
	let reloading = false;
	this.saveState = () => {
		reloading = true;
		return { members, own: me.own, scanning, debugLog };
	};
	this.loadState = state => {
		if (!state || !state.members) return;
		for (const [key, member] of state.members) members.set(key, member);
		for (const [id, entry] of state.own) me.own.set(id, entry);
		({ scanning, debugLog } = state);
		// the new code may filter differently: bring the party rows in line with it
		applyFilter();
		sweepNext();
	};

	this.destructor = () => {
		if (sweepTimer) mod.clearTimeout(sweepTimer);
		if (!reloading) {
			// put hidden buffs back so nothing stays missing after unloading the mod
			const { enabled } = cfg;
			cfg.enabled = false;
			try { applyFilter(); } catch (e) { /* ignore */ }
			cfg.enabled = enabled;
		}
		command.remove("pbf");
	};
};
