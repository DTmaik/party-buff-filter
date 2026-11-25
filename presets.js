"use strict";

// Buff (abnormality) ids per class skill / item group, collected from the game data.

const LOGIN_BUFFS = require("./login-buffs");
let CATEGORIES = { "consumables": [], "brooch": [] };
try {
	// Buffs applied by usable items (scrolls, potions, food, ...) and by brooches
	CATEGORIES = require("./categories.json");
} catch (e) { /* keep empty */ }

// Always shown while the mod is on (so Priests/Mystics can see who still has their buffs).
const BASE = {
	"priest": [
		13, // Unchained Goddess
		15, // Blessing of Zenobia
		201, 202, // Blessing of Shakan I-II
		800100, 800101, 800102, 800103, 800104, 800105, 800106, 800107, 800108, // Regeneration Circle I-IX
		905, // Regeneration Circle - MP Restoration
		800200, // Mana Infusion
		800300, 800301, 800302, 800303, 800304, 900800304, // Kaia's Shield I-V
		800400, // Blessing of Arachne
		800500, 800501, // Blessing of Seren I-II
		800600, 800601, 800602, 800603, 800604, // Blessing of Balder I-V
		801000, 801001, // Guardian Sanctuary I-II
		801100, 801101, // Divine Respite I-II
		801400, 801401, 801402, 801403, 801404, 801405, 801406, 801407, 801408, 801409, 801410, // Restorative Burst I-XI
		906, // Restorative Burst - MP Restoration
		801500, 801501, 801502, 801503, // Energy Stars I-IV
		904, // Energy Stars Amplification
		801700 // Grace of Resurrection
	],
	"mystic": [
		601, 602, 603, 900000602, 900000603, // Titanic Wrath I-III
		907, // Titanic Wrath - Acceleration
		900000604, // Titanic Wrath: Attack Speed
		700400, 700401, 700402, 700403, 700404, 700405, 700406, 700407, 700408, // Titanic Favor I-IX
		908, // Titanic Favor - Protection
		700100, // Vow of Rebirth
		700200, 700201, 700202, 700203, // Aura of the Unyielding I-IV
		700300, // Aura of the Tenacious
		700600, 700601, // Aura of the Merciless I-II
		700700, 700701, // Aura of the Swift I-II
		700900, // Mana Infusion
		27120 // Glyph of Grounding (Thrall of Protection glyph: party Endurance +10%, 10 min)
	]
};

// Numbered presets ("pbf preset 2"). ON = this group is shown in the party window.
// The order here is the numbering in game. Checked top to bottom; the first match decides.
const PRESETS = [
	{
		"key": "login",
		"name": "Login/account buffs (Vanguard, Elite perks, XP/reputation/gold boosts)",
		"default": true,
		"ids": LOGIN_BUFFS
	},
	{
		"key": "consumables",
		"name": "Scrolls, Nostrums, Crystalbinds, potions, food",
		"default": true,
		"ids": CATEGORIES.consumables
	},
	{
		"key": "brooch",
		"name": "Brooch buffs",
		"default": true,
		"ids": CATEGORIES.brooch
	},
	{
		"key": "charms",
		"name": "Charms",
		"default": true,
		"charms": true
	},
	{
		"key": "kaia",
		"name": "Kaia's Protection (incl. Elite)",
		"default": true,
		"ids": [
			4851, 4852, // Kaia's Protection
			8004950 // Elite Kaia's Protection
		]
	},
	{
		"key": "burst",
		"name": "Class burst buffs (Deadly Gamble, In Cold Blood, Adrenaline Rush, Guardian Shout, Shadow Reaping, Bloodlust)",
		"default": true,
		"ids": [
			100800, 100801, 900100800, 900100801, // Warrior: Deadly Gamble I-II
			100802, 100803, 200731, // Warrior: Deadly Gamble II (reduced cooldown)
			300800, 300801, // Slayer: In Cold Blood I-II
			200700, 200701, // Lancer: Adrenaline Rush I-II
			200200, 200201, 200202, // Lancer: Guardian Shout I-III
			10151010, // Reaper: Shadow Reaping
			400700, 400701 // Berserker: Bloodlust I-II
		]
	},
	{
		"key": "other",
		"name": "Everything else (all other buffs)",
		"default": true,
		"other": true
	}
];

module.exports = { BASE, PRESETS };
