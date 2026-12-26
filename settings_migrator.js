"use strict";

const DefaultSettings = {
	"enabled": false, // off until "pbf on"; the choice is saved
	// Numbered presets (see presets.js). true = this group is shown in the party window.
	// Priest/Mystic buffs and debuffs are always shown and are not presets.
	"presets": {
		"login": true, // 1 Login/account buffs
		"consumables": true, // 2 Scrolls, Nostrums, Crystalbinds, potions, food
		"brooch": true, // 3 Brooch buffs
		"charms": true, // 4 Charms
		"kaia": true, // 5 Kaia's Protection (incl. Elite)
		"burst": true, // 6 Class burst buffs (Deadly Gamble, In Cold Blood, Adrenaline Rush, ...)
		"other": true // 7 Everything else
	},
	"whitelist": [], // single buff ids that are always shown ("pbf show <id>")
	"blacklist": [], // single buff ids that are always hidden ("pbf hide <id>")
	"hideDebuffs": false, // true = debuffs are hidden too
	"hideOwnLogin": false // true = your own login buffs are hidden in your buff bar ("pbf own")
};

const defaults = () => JSON.parse(JSON.stringify(DefaultSettings));

// Fresh install: defaults. Newer settings version: keep the user's values, add new keys.
module.exports = function MigrateSettings(from_ver, to_ver, settings) {
	const def = defaults();
	if (from_ver === null || !settings) return def;
	return { ...def, ...settings, "presets": { ...def.presets, ...(settings.presets || {}) } };
};
