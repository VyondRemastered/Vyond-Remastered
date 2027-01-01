const fUtil = require("../fileUtil.js");
const fs = require("fs");
const path = require("path");
const configPath = path.join(__dirname, "../../config.json");
const folder = process.env.THEME_FOLDER;

const themeLists = {
	"themelist": "themelist.xml",
	"themelist-allthemes": "themelist-allthemes.xml",
	"themelist-nobusiness": "themelist-nobusiness.xml",
	"themelist-all-nobusiness": "themelist-all-nobusiness.xml",
};

module.exports = function (req, res, url) {
	if (req.method !== "POST" || url.path !== "/goapi/getThemeList/") return;

	res.setHeader("Content-Type", "application/zip");

	// read on every request so config changes apply without a restart
	let config = {};
	try {
		config = JSON.parse(fs.readFileSync(configPath, "utf8"));
	} catch (e) {
		console.error("Could not read config.json:", e.message);
	}

	// falls back to themelist.xml if themeListType is missing or unrecognized
	const fileName = themeLists[config.themeListType] || themeLists["themelist"];

	fUtil
		.zippy(`${folder}/${fileName}`, "themelist.xml")
		.then((b) => res.end(b))
		.catch((e) => {
			res.statusCode = 500;
			res.end(String(e));
		});

	return true;
};
