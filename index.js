"use strict";

// Party Buff Filter (Patch 31)
// ------------------------------
// The party window gets its buff icons from S_PARTY_MEMBER_ABNORMAL_ADD / _REFRESH
// (serverId + playerId + abnormality id) and from S_PARTY_MEMBER_BUFF_UPDATE (a full list of
// one member's buffs and charms, e.g. right after joining). This mod drops the ones you don't want,
// so the rows only show e.g. Priest + Mystic buffs. Purely client-side display:
// your own buff bar (S_ABNORMALITY_BEGIN) and the actual buffs are not touched.
//
// Hidden buffs are remembered, so when you change the filter they are put back
// with their remaining duration (and newly hidden ones are removed right away).
//
// Model: Priest + Mystic buffs and debuffs are always shown. Every other buff belongs to
// one numbered preset (login buffs, consumables, brooch, charms, Kaia, class bursts,
// everything else); a preset that is ON is shown, OFF is hidden.
//
// Party members standing near you also get their buffs/charms sent as normal player
// packets (S_ABNORMALITY_BEGIN / _REFRESH, S_ADD_CHARM_STATUS with their gameId), e.g. at a
// dungeon entrance or a campfire. Those are filtered the same way. A player's gameId is
// matched to a party member through S_SPAWN_USER; your own character is never spawned that
// way, so your own buff bar is never touched.

const fs = require("fs");
const path = require("path");
const { BASE, PRESETS } = require("./presets");
const LOGIN_BUFFS = require("./login-buffs");

const BASE_SET = new Set([...BASE.priest, ...BASE.mystic]);
const CATEGORY_OF = new Map(); // abnormality id -> preset key (first preset in the list wins)
for (const preset of PRESETS) {
	for (const id of preset.ids || []) {
		if (!CATEGORY_OF.has(id)) CATEGORY_OF.set(id, preset.key);
	}
}
const PRESET_NUM = Object.fromEntries(PRESETS.map((p, i) => [p.key, i + 1]));

let ABNORMALS = {};
try {
	// { "id": ["Name", isBuff (1/0)] } from the game's client data
	ABNORMALS = require("./abnormalities.json");
} catch (e) {
	ABNORMALS = {};
}

let CHARMS = {};
try {
	// { "id": "Name" } charm names from the game's client data
	CHARMS = require("./charms.json");
} catch (e) {
	CHARMS = {};
}

const INFINITE = 0x7fff0000; // durations at/above this (or <= 0) are treated as "no timer"
const MAX_FIND = 15;

module.exports = function PartyBuffFilter(mod) {
	const { command } = mod;

	// memberKey -> Map(abnormalId -> { ev, at, hidden })
	const tracked = new Map();
	// memberKey -> Map(charmId -> { ev, at, hidden, enabled }) - charms use their own packets
	const charms = new Map();
	// memberKey -> name (from S_PARTY_MEMBER_LIST)
	const memberNames = new Map();
	// gameId (string) -> memberKey for players spawned near you (S_SPAWN_USER)
	const spawned = new Map();
	// gameId -> Map(abnormalId -> { ev, at, hidden }) - buffs of nearby party members (player packets)
	const entityBuffs = new Map();
	// gameId -> Map(charmId -> { ev, at, hidden }) - charms of nearby party members (player packets)
	const entityCharms = new Map();
	let debugLog = false;

	let userShown = new Set(); // ids the user explicitly asked to show ("pbf show <id>")
	let blocked = new Set();
	// members whose rows were already cleaned of login/blacklisted buffs since load / last change
	const swept = new Set();
	let sweepTimer = null;
	let scanning = false;
	let scanSeen = new Set();

	const key = (serverId, playerId) => `${serverId}:${playerId}`;

	// ---------------------------------------------------------------- settings
	function sanitizeIds(list) {
		return [...new Set((list || []).map(Number).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
	}

	function rebuild() {
		mod.settings.whitelist = sanitizeIds(mod.settings.whitelist);
		mod.settings.blacklist = sanitizeIds(mod.settings.blacklist);
		const s = mod.settings;
		const old = s.presets || {};
		const presets = {};
		// keep only known presets, missing ones get their default
		for (const p of PRESETS) presets[p.key] = typeof old[p.key] === "boolean" ? old[p.key] : !!p.default;
		s.presets = presets;

		userShown = new Set(s.whitelist);
		blocked = new Set(s.blacklist);
	}
	rebuild();

	// ------------------------------------------------------------------ lookup
	function abnormalName(id) {
		const entry = ABNORMALS[id];
		return entry && entry[0] ? entry[0] : null;
	}

	function isBuff(id) {
		const entry = ABNORMALS[id];
		return entry ? entry[1] === 1 : null; // null = unknown id
	}

	function label(id) {
		const name = abnormalName(id);
		return name ? `${id} (${name})` : `${id}`;
	}

	function memberName(serverId, playerId) {
		return memberNames.get(key(serverId, playerId)) || `player ${playerId}`;
	}

	// ------------------------------------------------------------------ filter
	// "base" (Priest/Mystic), a preset key, "debuff" or "unknown"
	function categoryOf(id) {
		if (BASE_SET.has(id)) return "base";
		if (CATEGORY_OF.has(id)) return CATEGORY_OF.get(id);
		const buff = isBuff(id);
		if (buff === false) return "debuff";
		if (buff === null) return "unknown";
		return "other";
	}

	function categoryLabel(cat) {
		if (cat === "base") return "Priest/Mystic (always shown)";
		if (cat === "debuff") return "debuff (always shown)";
		if (cat === "unknown") return "unknown (always shown)";
		return `preset ${PRESET_NUM[cat]} ${cat}`;
	}

	function shouldHide(id) {
		if (!mod.settings.enabled) return false;
		if (blocked.has(id)) return true;
		if (userShown.has(id)) return false;

		const cat = categoryOf(id);
		if (cat === "base" || cat === "unknown") return false;
		if (cat === "debuff") return !!mod.settings.hideDebuffs;
		return !mod.settings.presets[cat];
	}

	function remember(ev, hidden) {
		const k = key(ev.serverId, ev.playerId);
		let buffs = tracked.get(k);
		if (!buffs) tracked.set(k, buffs = new Map());
		buffs.set(ev.id, {
			"ev": { "serverId": ev.serverId, "playerId": ev.playerId, "id": ev.id, "duration": ev.duration, "unk": ev.unk, "stacks": ev.stacks },
			"at": Date.now(),
			hidden
		});
	}

	function scan(ev, hidden) {
		if (!scanning) return;
		const seenKey = `${ev.id}`;
		if (scanSeen.has(seenKey)) return;
		scanSeen.add(seenKey);

		const state = vis(!hidden);
		command.message(`[scan] ${memberName(ev.serverId, ev.playerId)}: <font color="#ffdd55">${label(ev.id)}</font> - ${categoryLabel(categoryOf(ev.id))}, ${state}`);
	}

	function onAbnormal(ev) {
		const hidden = shouldHide(ev.id);
		remember(ev, hidden);
		scan(ev, hidden);
		dbg(`PARTY buff ${memberName(ev.serverId, ev.playerId)} ${label(ev.id)} dur=${ev.duration} -> ${hidden ? "HIDDEN" : "visible"}`);
		if (hidden) return false;
	}

	// ------------------------------------------------------------------ charms
	function charmsHidden() {
		return !!mod.settings.enabled && !mod.settings.presets.charms;
	}

	function charmLabel(id) {
		return CHARMS[id] ? `${id} (${CHARMS[id]})` : `${id}`;
	}

	function rememberCharm(serverId, playerId, id, duration, status, hidden) {
		const k = key(serverId, playerId);
		let list = charms.get(k);
		if (!list) charms.set(k, list = new Map());
		const old = list.get(id);
		list.set(id, { "ev": { serverId, playerId, id, duration, status }, "at": Date.now(), hidden, "enabled": old ? old.enabled : false });
	}

	function scanCharm(serverId, playerId, id, hidden) {
		if (!scanning || scanSeen.has(`c${id}`)) return;
		scanSeen.add(`c${id}`);
		const state = vis(!hidden);
		command.message(`[scan] ${memberName(serverId, playerId)}: charm <font color="#ffdd55">${charmLabel(id)}</font> - ${categoryLabel("charms")}, ${state}`);
	}

	function applyCharms(now, counts) {
		const hide = charmsHidden();
		for (const [k, list] of charms) {
			for (const [id, entry] of list) {
				if (entry.hidden === hide) continue;

				if (hide) {
					mod.send("S_PARTY_MEMBER_CHARM_DEL", "*", { "serverId": entry.ev.serverId, "playerId": entry.ev.playerId, id });
					entry.hidden = true;
					counts.removed++;
					continue;
				}

				const ev = { ...entry.ev };
				if (ev.duration > 0 && ev.duration < INFINITE) {
					ev.duration -= now - entry.at;
					if (ev.duration <= 500) {
						list.delete(id);
						continue;
					}
				}
				mod.send("S_PARTY_MEMBER_CHARM_ADD", "*", ev);
				if (entry.enabled) mod.send("S_PARTY_MEMBER_CHARM_ENABLE", "*", { "serverId": ev.serverId, "playerId": ev.playerId, id });
				entry.ev = ev;
				entry.at = now;
				entry.hidden = false;
				counts.shown++;
			}
			if (!list.size) charms.delete(k);
		}
	}

	// Re-evaluate everything we know after a settings change.
	function applyFilter() {
		const now = Date.now();
		let shown = 0;
		let removed = 0;

		for (const [k, buffs] of tracked) {
			for (const [id, entry] of buffs) {
				const hide = shouldHide(id);
				if (hide === entry.hidden) continue;

				if (hide) {
					mod.send("S_PARTY_MEMBER_ABNORMAL_DEL", "*", { "serverId": entry.ev.serverId, "playerId": entry.ev.playerId, id });
					entry.hidden = true;
					removed++;
					continue;
				}

				const ev = { ...entry.ev };
				if (ev.duration > 0 && ev.duration < INFINITE) {
					ev.duration -= now - entry.at;
					if (ev.duration <= 500) { // already ran out while hidden
						buffs.delete(id);
						continue;
					}
				}
				mod.send("S_PARTY_MEMBER_ABNORMAL_ADD", "*", ev);
				entry.ev = ev;
				entry.at = now;
				entry.hidden = false;
				shown++;
			}
			if (!buffs.size) tracked.delete(k);
		}

		const counts = { shown, removed };
		applyCharms(now, counts);
		applyEntities(now, counts);
		return counts;
	}

	// ----------------------------------------------- nearby party members (player packets)
	function memberOfTarget(target) {
		const k = spawned.get(String(target));
		return k && memberNames.has(k) ? k : null;
	}

	function remaining(ev, entry, now) {
		if (!(ev.duration > 0 && ev.duration < INFINITE)) return ev.duration;
		return ev.duration - (now - entry.at);
	}

	function applyEntities(now, counts) {
		for (const [gid, buffs] of entityBuffs) {
			for (const [id, entry] of buffs) {
				const hide = shouldHide(id);
				if (hide === entry.hidden) continue;
				if (hide) {
					mod.send("S_ABNORMALITY_END", "*", { "target": entry.ev.target, id });
					entry.hidden = true;
					counts.removed++;
					continue;
				}
				const ev = { ...entry.ev, "duration": remaining(entry.ev, entry, now) };
				if (entry.ev.duration > 0 && entry.ev.duration < INFINITE && ev.duration <= 500) {
					buffs.delete(id);
					continue;
				}
				mod.send("S_ABNORMALITY_BEGIN", "*", ev);
				entry.ev = ev;
				entry.at = now;
				entry.hidden = false;
				counts.shown++;
			}
			if (!buffs.size) entityBuffs.delete(gid);
		}

		// Charms sent as player packets can only be put back (there is no "remove charm of
		// player X" packet), so newly hidden ones stay until they run out or get replaced.
		const hideCharms = charmsHidden();
		for (const [gid, list] of entityCharms) {
			for (const [id, entry] of list) {
				if (hideCharms || !entry.hidden) continue;
				const ev = { ...entry.ev, "duration": remaining(entry.ev, entry, now) };
				if (entry.ev.duration > 0 && entry.ev.duration < INFINITE && ev.duration <= 500) {
					list.delete(id);
					continue;
				}
				mod.send("S_ADD_CHARM_STATUS", "*", ev);
				entry.ev = ev;
				entry.at = now;
				entry.hidden = false;
				counts.shown++;
			}
			if (!list.size) entityCharms.delete(gid);
		}
	}

	function forgetNearby() {
		spawned.clear();
		entityBuffs.clear();
		entityCharms.clear();
	}

	function forgetAll() {
		tracked.clear();
		charms.clear();
		memberNames.clear();
		swept.clear();
	}

	function dbg(text) {
		if (!debugLog) return;
		try {
			fs.appendFileSync(path.join(__dirname, "debug.log"), `${new Date().toISOString()} ${text}\n`);
		} catch (e) { /* ignore */ }
	}

	// Login buffs (and blacklisted ids) are often sent only once, e.g. before the mod was
	// (re)loaded, so we never saw them. Remove them from each member's row anyway: a DEL for
	// a buff the member doesn't have is ignored by the client.
	function sweepIds() {
		const ids = new Set(mod.settings.blacklist);
		if (!mod.settings.presets.login) LOGIN_BUFFS.forEach(id => ids.add(id));
		userShown.forEach(id => ids.delete(id));
		return [...ids];
	}

	function sweepMember(k) {
		const [serverId, playerId] = k.split(":").map(Number);
		const buffs = tracked.get(k);
		for (const id of sweepIds()) {
			const entry = buffs && buffs.get(id);
			if (entry && entry.hidden) continue;
			mod.send("S_PARTY_MEMBER_ABNORMAL_DEL", "*", { serverId, playerId, id });
			if (entry) entry.hidden = true;
		}
		swept.add(k);
	}

	function runSweep() {
		sweepTimer = null;
		if (!mod.settings.enabled) return;
		for (const k of memberNames.keys()) {
			if (!swept.has(k)) sweepMember(k);
		}
	}

	function scheduleSweep(delay = 1000) {
		if (sweepTimer) mod.clearTimeout(sweepTimer);
		sweepTimer = mod.setTimeout(runSweep, delay);
	}

	// Learn party members from any packet that carries serverId/playerId (needed after a
	// reload, when S_PARTY_MEMBER_LIST was already sent).
	function seeMember(serverId, playerId, name) {
		const k = key(serverId, playerId);
		const known = memberNames.has(k);
		if (name || !known) memberNames.set(k, name || memberNames.get(k) || `player ${playerId}`);
		if (!swept.has(k)) scheduleSweep();
	}

	function save() {
		// Toolbox also saves on exit; saving right away keeps the choice even after a crash.
		try {
			if (typeof mod.saveSettings === "function") mod.saveSettings();
		} catch (e) { /* ignore */ }
	}

	// ------------------------------------------------------------------- hooks
	function hookSafe(name, version, opts, cb) {
		try {
			mod.hook(name, version, opts, cb);
		} catch (e) {
			mod.warn(`Could not hook ${name}: ${e.message}`);
		}
	}

	hookSafe("S_PARTY_MEMBER_ABNORMAL_ADD", "*", { "order": 100 }, onAbnormal);
	hookSafe("S_PARTY_MEMBER_ABNORMAL_REFRESH", "*", { "order": 100 }, onAbnormal);

	hookSafe("S_PARTY_MEMBER_ABNORMAL_DEL", "*", {}, ev => {
		const buffs = tracked.get(key(ev.serverId, ev.playerId));
		if (buffs) buffs.delete(ev.id);
	});

	hookSafe("S_PARTY_MEMBER_ABNORMAL_CLEAR", "*", {}, ev => {
		tracked.delete(key(ev.serverId, ev.playerId));
	});

	hookSafe("S_PARTY_MEMBER_CHARM_ADD", "*", { "order": 100 }, ev => {
		const hidden = charmsHidden();
		rememberCharm(ev.serverId, ev.playerId, ev.id, ev.duration, ev.status, hidden);
		scanCharm(ev.serverId, ev.playerId, ev.id, hidden);
		dbg(`PARTY charm add ${memberName(ev.serverId, ev.playerId)} ${charmLabel(ev.id)} status=${ev.status} -> ${hidden ? "HIDDEN" : "visible"}`);
		if (hidden) return false;
	});

	hookSafe("S_PARTY_MEMBER_CHARM_ENABLE", "*", { "order": 100 }, ev => {
		const list = charms.get(key(ev.serverId, ev.playerId));
		const entry = list && list.get(ev.id);
		if (entry) entry.enabled = true;
		const hidden = charmsHidden();
		dbg(`PARTY charm enable ${memberName(ev.serverId, ev.playerId)} ${charmLabel(ev.id)} known=${!!entry} -> ${hidden ? "HIDDEN" : "visible"}`);
		// Block it even for charms we never saw added: otherwise the icon pops up again.
		if (hidden) return false;
	});

	hookSafe("S_PARTY_MEMBER_CHARM_DEL", "*", {}, ev => {
		const list = charms.get(key(ev.serverId, ev.playerId));
		if (list) list.delete(ev.id);
	});

	hookSafe("S_PARTY_MEMBER_CHARM_RESET", "*", { "order": 100 }, ev => {
		const hidden = charmsHidden();
		charms.delete(key(ev.serverId, ev.playerId));
		for (const c of ev.charms || []) {
			rememberCharm(ev.serverId, ev.playerId, c.charmId, c.duration, c.status, hidden);
			scanCharm(ev.serverId, ev.playerId, c.charmId, hidden);
		}
		if (hidden && ev.charms && ev.charms.length) {
			ev.charms = [];
			return true;
		}
	});

	// Full snapshot of one member's buffs + charms, sent when you join a party and for members
	// that are far away / in another zone. Replaces everything known for that row.
	hookSafe("S_PARTY_MEMBER_BUFF_UPDATE", "*", { "order": 100 }, ev => {
		const k = key(ev.serverId, ev.playerId);
		seeMember(ev.serverId, ev.playerId);
		let changedPacket = false;

		tracked.delete(k);
		const abnormals = [];
		for (const a of ev.abnormals || []) {
			const hidden = shouldHide(a.id);
			remember({ "serverId": ev.serverId, "playerId": ev.playerId, ...a }, hidden);
			scan({ "serverId": ev.serverId, "playerId": ev.playerId, "id": a.id }, hidden);
			dbg(`PARTY snapshot buff ${memberName(ev.serverId, ev.playerId)} ${label(a.id)} dur=${a.duration} -> ${hidden ? "HIDDEN" : "visible"}`);
			if (hidden) changedPacket = true;
			else abnormals.push(a);
		}

		const hideCharms = charmsHidden();
		charms.delete(k);
		for (const c of ev.conditions || []) {
			rememberCharm(ev.serverId, ev.playerId, c.id, c.duration, c.status, hideCharms);
			scanCharm(ev.serverId, ev.playerId, c.id, hideCharms);
			dbg(`PARTY snapshot charm ${memberName(ev.serverId, ev.playerId)} ${charmLabel(c.id)} status=${c.status} -> ${hideCharms ? "HIDDEN" : "visible"}`);
		}
		if (hideCharms && ev.conditions && ev.conditions.length) changedPacket = true;

		if (!changedPacket) return;
		ev.abnormals = abnormals;
		if (hideCharms) ev.conditions = [];
		return true;
	});

	hookSafe("S_PARTY_MEMBER_LIST", "*", {}, ev => {
		// A new list (join, zone change) can come with fresh login buffs: clean every row again.
		swept.clear();
		for (const m of ev.members || []) seeMember(m.serverId, m.playerId, m.name);
		scheduleSweep();
	});

	hookSafe("S_PARTY_MEMBER_STAT_UPDATE", "*", {}, ev => {
		seeMember(ev.serverId, ev.playerId);
	});

	hookSafe("S_LEAVE_PARTY_MEMBER", "*", {}, ev => {
		const k = key(ev.serverId, ev.playerId);
		tracked.delete(k);
		charms.delete(k);
		memberNames.delete(k);
		swept.delete(k);
	});

	// --- nearby party members: their buffs/charms as normal player packets
	hookSafe("S_SPAWN_USER", "*", {}, ev => {
		spawned.set(String(ev.gameId), key(ev.serverId, ev.playerId));
	});

	hookSafe("S_DESPAWN_USER", "*", {}, ev => {
		const gid = String(ev.gameId);
		spawned.delete(gid);
		entityBuffs.delete(gid);
		entityCharms.delete(gid);
	});

	function onPlayerAbnormal(ev, source) {
		const k = memberOfTarget(ev.target);
		if (!k) return;
		const gid = String(ev.target);
		const hidden = shouldHide(ev.id);
		let buffs = entityBuffs.get(gid);
		if (!buffs) entityBuffs.set(gid, buffs = new Map());
		const old = buffs.get(ev.id);
		buffs.set(ev.id, {
			"ev": { "target": ev.target, "source": source !== undefined ? source : (old ? old.ev.source : 0n), "id": ev.id, "duration": ev.duration, "unk": ev.unk, "stacks": ev.stacks },
			"at": Date.now(),
			hidden
		});
		const [serverId, playerId] = k.split(":").map(Number);
		scan({ serverId, playerId, "id": ev.id }, hidden);
		dbg(`NEARBY buff ${memberName(serverId, playerId)} ${label(ev.id)} dur=${ev.duration} -> ${hidden ? "HIDDEN" : "visible"}`);
		if (hidden) return false;
	}

	hookSafe("S_ABNORMALITY_BEGIN", "*", { "order": 100 }, ev => onPlayerAbnormal(ev, ev.source));
	hookSafe("S_ABNORMALITY_REFRESH", "*", { "order": 100 }, ev => onPlayerAbnormal(ev));

	hookSafe("S_ABNORMALITY_END", "*", {}, ev => {
		const buffs = entityBuffs.get(String(ev.target));
		if (buffs) buffs.delete(ev.id);
	});

	hookSafe("S_ADD_CHARM_STATUS", "*", { "order": 100 }, ev => {
		const k = memberOfTarget(ev.target);
		if (!k) return;
		const gid = String(ev.target);
		const hidden = charmsHidden();
		let list = entityCharms.get(gid);
		if (!list) entityCharms.set(gid, list = new Map());
		list.set(ev.id, { "ev": { "target": ev.target, "id": ev.id, "status": ev.status, "duration": ev.duration }, "at": Date.now(), hidden });
		const [serverId, playerId] = k.split(":").map(Number);
		scanCharm(serverId, playerId, ev.id, hidden);
		dbg(`NEARBY charm ${memberName(serverId, playerId)} ${charmLabel(ev.id)} status=${ev.status} -> ${hidden ? "HIDDEN" : "visible"}`);
		if (hidden) return false;
	});

	for (const name of ["S_LEAVE_PARTY", "S_LOGIN", "S_RETURN_TO_LOBBY"])
		hookSafe(name, "raw", {}, () => { forgetAll(); });
	// New zone / login: every player is spawned again
	for (const name of ["S_LOAD_TOPO", "S_LOGIN", "S_RETURN_TO_LOBBY"])
		hookSafe(name, "raw", {}, () => { forgetNearby(); });

	// ---------------------------------------------------------------- commands
	function onOff(value) {
		return value ? '<font color="#77ff77">ON</font>' : '<font color="#ff7777">OFF</font>';
	}

	// Preset / buff state: red VISIBLE = shown in the party window, green HIDDEN = filtered out.
	function vis(shown) {
		return shown ? '<font color="#ff7777">VISIBLE</font>' : '<font color="#77ff77">HIDDEN</font>';
	}

	// The game chat cuts off long messages, so multi-line output is sent line by line.
	function say(lines) {
		lines.forEach(line => command.message(line));
	}

	function status() {
		const hiddenPresets = PRESETS.filter(p => !mod.settings.presets[p.key]).map(p => `${PRESET_NUM[p.key]} ${p.key}`).join(", ") || "none";
		command.message(
			`Party Buff Filter ${onOff(mod.settings.enabled)} | hidden presets: <font color="#77ff77">${hiddenPresets}</font>` +
			` | always shown ids: ${mod.settings.whitelist.length} | always hidden ids: ${mod.settings.blacklist.length}` +
			` | hide debuffs: ${onOff(mod.settings.hideDebuffs)}`
		);
	}

	function presetList() {
		say([
			'<font color="#ffdd55">Presets</font> (red VISIBLE = shown, green HIDDEN = filtered out; Priest/Mystic buffs and debuffs are always visible)',
			...PRESETS.map(p => {
				const size = p.charms ? "" : p.other ? "" : ` (${p.ids.length})`;
				return `<font color="#ffdd55">${PRESET_NUM[p.key]}</font> ${p.name}${size} ${vis(mod.settings.presets[p.key])}`;
			}),
			'Toggle: "pbf preset 1 3" | hide all: "pbf preset off" | show all: "pbf preset on"'
		]);
	}

	function setAllPresets(value) {
		PRESETS.forEach(p => { mod.settings.presets[p.key] = value; });
	}

	function presetByArg(arg) {
		const n = Number(arg);
		if (Number.isInteger(n) && n >= 1 && n <= PRESETS.length) return PRESETS[n - 1];
		return PRESETS.find(p => p.key === String(arg).toLowerCase()) || null;
	}

	const RETURN_HINT = '<font color="#aaaaaa">Buffs the mod never received (they were already there before it was loaded) only come back after a zone change.</font>';

	function changed(text, hint = false) {
		rebuild();
		save();
		const { shown, removed } = applyFilter();
		swept.clear();
		runSweep();
		command.message(`${text}${shown || removed ? ` <font color="#aaaaaa">(${shown} shown again, ${removed} removed)</font>` : ""}`);
		if (hint) command.message(RETURN_HINT);
	}

	function parseIds(args) {
		const ids = [];
		const bad = [];
		for (const a of args) {
			const n = Number(a);
			if (Number.isInteger(n) && n > 0) ids.push(n);
			else bad.push(a);
		}
		if (bad.length) command.message(`<font color="#ff7777">Not an id:</font> ${bad.join(", ")} - use "pbf find &lt;name&gt;" to get the id.`);
		return ids;
	}

	// Print everything currently known on the party rows (buffs + charms), grouped by member.
	function listCurrent() {
		const keys = new Set([...tracked.keys(), ...charms.keys()]);
		if (!keys.size) {
			command.message(memberNames.size
				? "No party buffs recorded yet. They are recorded when the server sends them (new casts, zone change)."
				: "You are not in a party (or the party list was not received yet).");
			return;
		}

		for (const k of keys) {
			const [serverId, playerId] = k.split(":").map(Number);
			const lines = [];
			for (const [id, entry] of tracked.get(k) || []) {
				lines.push(`<font color="#ffdd55">${label(id)}</font> ${categoryLabel(categoryOf(id))}, ${vis(!entry.hidden)}`);
				scanSeen.add(`${id}`);
			}
			for (const [id, entry] of charms.get(k) || []) {
				lines.push(`charm <font color="#ffdd55">${charmLabel(id)}</font> ${categoryLabel("charms")}, ${vis(!entry.hidden)}`);
				scanSeen.add(`c${id}`);
			}
			say([`[scan] ${memberName(serverId, playerId)} (${lines.length}):`, ...lines.map(l => `  ${l}`)]);
		}
	}

	function help() {
		say([
			`<font color="#ffdd55">Party Buff Filter</font> is ${onOff(mod.settings.enabled)} - commands:`,
			"pbf on / pbf off - turn the mod on/off (saved)",
			"pbf preset - list the numbered presets (visible / hidden)",
			"pbf preset 1 3 - switch presets 1 and 3 between visible and hidden (several at once)",
			"pbf preset off / pbf preset on - hide / show all presets",
			"pbf hide - hide all buffs except Priest/Mystic buffs (all presets off)",
			"pbf show - show all buffs again (all presets on)",
			"pbf hide &lt;id ...&gt; / pbf show &lt;id ...&gt; - always hide / always show single buffs",
			"pbf reset &lt;id ...&gt; - remove single buffs from those lists",
			"pbf status / pbf list - current settings"
		]);
	}

	command.add("pbf", {
		"$none"() { help(); },
		"on"() {
			mod.settings.enabled = true;
			changed(`Party Buff Filter ${onOff(true)}`);
		},
		"off"() {
			mod.settings.enabled = false;
			changed(`Party Buff Filter ${onOff(false)}`, true);
		},
		"preset"(...args) {
			if (!args.length) {
				presetList();
				return;
			}
			const first = String(args[0]).toLowerCase();
			if (first === "off" || first === "on") {
				setAllPresets(first === "on");
				changed(`All presets ${vis(first === "on")}`, first === "on");
				return;
			}

			const toggled = [];
			const bad = [];
			for (const arg of args) {
				const p = presetByArg(arg);
				if (!p) { bad.push(arg); continue; }
				if (toggled.includes(p)) continue;
				mod.settings.presets[p.key] = !mod.settings.presets[p.key];
				toggled.push(p);
			}
			if (bad.length) command.message(`<font color="#ff7777">Unknown preset:</font> ${bad.join(", ")} - use 1-${PRESETS.length}, see "pbf preset".`);
			if (!toggled.length) return;
			changed(toggled.map(p => `Preset ${PRESET_NUM[p.key]} (${p.key}) ${vis(mod.settings.presets[p.key])}`).join(", ") +
				(mod.settings.enabled ? "" : ' - the mod is OFF, turn it on with "pbf on"'));
		},
		"show"(...args) {
			if (!args.length) {
				setAllPresets(true);
				changed("All buffs are shown again (all presets ON).", true);
				return;
			}
			const ids = parseIds(args);
			if (!ids.length) return;
			mod.settings.whitelist.push(...ids);
			mod.settings.blacklist = mod.settings.blacklist.filter(id => !ids.includes(id));
			changed(`Always shown: <font color="#ffdd55">${ids.map(label).join(", ")}</font>`);
		},
		"hide"(...args) {
			if (!args.length) {
				setAllPresets(false);
				mod.settings.enabled = true;
				changed("All buffs hidden except Priest/Mystic buffs (debuffs stay visible).");
				return;
			}
			const ids = parseIds(args);
			if (!ids.length) return;
			mod.settings.blacklist.push(...ids);
			mod.settings.whitelist = mod.settings.whitelist.filter(id => !ids.includes(id));
			changed(`Always hidden: <font color="#ffdd55">${ids.map(label).join(", ")}</font>`);
		},
		"reset"(...args) {
			const ids = parseIds(args);
			if (!ids.length) return;
			mod.settings.whitelist = mod.settings.whitelist.filter(id => !ids.includes(id));
			mod.settings.blacklist = mod.settings.blacklist.filter(id => !ids.includes(id));
			changed(`Removed from lists: ${ids.map(label).join(", ")}`);
		},
		"list"() {
			const fmt = list => (list.length ? list.map(label).join(", ") : "-");
			status();
			command.message(`Always shown: ${fmt(mod.settings.whitelist)}`);
			command.message(`Always hidden: ${fmt(mod.settings.blacklist)}`);
		},
		"find"(...args) {
			const query = args.join(" ").trim().toLowerCase();
			if (!query) return command.message("Usage: pbf find &lt;name&gt;, e.g. pbf find nostrum");
			const hits = Object.entries(ABNORMALS).filter(([, e]) => e[0].toLowerCase().includes(query));
			if (!hits.length) return command.message(`Nothing found for "${query}".`);
			say([
				...hits.slice(0, MAX_FIND).map(([id, e]) => `<font color="#ffdd55">${id}</font> ${e[0]} - ${categoryLabel(categoryOf(+id))}`),
				...(hits.length > MAX_FIND ? [`... ${hits.length - MAX_FIND} more, be more specific.`] : [])
			]);
		},
		"scan"() {
			scanning = !scanning;
			scanSeen = new Set();
			command.message(`Scan ${onOff(scanning)}` + (scanning ? " - new buffs in the party window are printed once per id." : ""));
			if (scanning) listCurrent();
		},
		"debuffs"() {
			mod.settings.hideDebuffs = !mod.settings.hideDebuffs;
			changed(`Hide debuffs: ${onOff(mod.settings.hideDebuffs)}`);
		},
		"debug"() {
			debugLog = !debugLog;
			command.message(`Debug log ${onOff(debugLog)}` + (debugLog ? " - every party buff/charm packet is written to debug.log in the mod folder." : ""));
			dbg(`--- debug ${debugLog ? "on" : "off"} | members: ${[...memberNames.values()].join(", ") || "-"} | nearby: ${[...spawned.values()].filter(k => memberNames.has(k)).map(k => memberNames.get(k)).join(", ") || "-"}`);
		},
		"status": status,
		"help": help,
		"$default"() { help(); }
	});

	// ------------------------------------------------------------- hot reload
	// "proxy reload party-buff-filter" calls saveState() on the old instance, unloads it and
	// hands the state to loadState() of the new one, so known buffs survive a reload.
	let reloading = false;

	this.saveState = () => {
		reloading = true;
		return { tracked, charms, memberNames, spawned, entityBuffs, entityCharms, "swept": [...swept], scanning, debugLog };
	};

	this.loadState = state => {
		if (!state) return;
		for (const [k, v] of state.tracked || []) tracked.set(k, v);
		for (const [k, v] of state.charms || []) charms.set(k, v);
		for (const [k, v] of state.memberNames || []) memberNames.set(k, v);
		for (const [k, v] of state.spawned || []) spawned.set(k, v);
		for (const [k, v] of state.entityBuffs || []) entityBuffs.set(k, v);
		for (const [k, v] of state.entityCharms || []) entityCharms.set(k, v);
		debugLog = !!state.debugLog;
		for (const k of state.swept || []) swept.add(k);
		scanning = !!state.scanning;
		// The new code may filter differently: bring the party rows in line with it.
		applyFilter();
		runSweep();
	};

	this.destructor = () => {
		if (sweepTimer) mod.clearTimeout(sweepTimer);
		if (reloading) {
			// Reload: keep the rows as they are, the new instance takes over the state.
			command.remove("pbf");
			return;
		}
		// Put hidden buffs back so nothing stays missing after unloading the mod.
		const wasEnabled = mod.settings.enabled;
		mod.settings.enabled = false;
		try { applyFilter(); } catch (e) { /* ignore */ }
		mod.settings.enabled = wasEnabled;
		command.remove("pbf");
	};
};
