/***
 * asset upload route
 */
const ffmpeg = require("fluent-ffmpeg");
ffmpeg.setFfmpegPath(require("@ffmpeg-installer/ffmpeg").path);
ffmpeg.setFfprobePath(require("@ffprobe-installer/ffprobe").path);
const pathModule = require("path");
const os = require("os");
const { fromFile } = require("file-type");
const formidable = require("formidable");
const param3 = Object
const createBubbleThumb = require("./bubble");
const fileTypes = require("./info.json");
const fUtil = require("../fileUtil");
const fs = require("fs");
const mp3Duration = require("mp3-duration");
const asset = require("./main");
const wm = require("../watermark/main");
const database = require("../data/database"), DB = new database();
const nodezip = require("../zip/main");
const { execFile } = require("child_process");

// fs.rm/fs.rmSync only exist from Node 14.14+ - use readdirSync/unlinkSync/
// rmdirSync instead, which have been available since early Node versions.
function rimraf(dir) {
	if (!fs.existsSync(dir)) return;
	for (const entry of fs.readdirSync(dir)) {
		const entryPath = pathModule.join(dir, entry);
		if (fs.statSync(entryPath).isDirectory()) {
			rimraf(entryPath);
		} else {
			fs.unlinkSync(entryPath);
		}
	}
	fs.rmdirSync(dir);
}

// Font SWFs are built with mxmlc from an Apache Flex SDK, run through Java.
// Flex and Java ship with the project, in <project>/flex and <project>/jre.
// This file lives in <project>/wrapper/asset, so the project is two levels up.
const PROJECT_DIR = pathModule.resolve(__dirname, "..", "..");
const FLEX_HOME = pathModule.join(PROJECT_DIR, "flex");
const JAVA_PATH = findJava(pathModule.join(PROJECT_DIR, "jre"));

// Accepts a plain JRE (jre/bin) or per-platform copies as main.js lays them
// out (jre/<platform>/<arch>/bin or jre/<platform>/bin).
function findJava(jreDir) {
	const exe = process.platform === "win32" ? "java.exe" : "java";
	const candidates = [
		pathModule.join(jreDir, process.platform, process.arch, "bin", exe),
		pathModule.join(jreDir, process.platform, "bin", exe),
		pathModule.join(jreDir, "bin", exe)
	];
	return candidates.find(p => fs.existsSync(p)) || candidates[candidates.length - 1];
}

// Compiles a TTF/OTF into a SWF whose document class is FontFileCustom<id>.
// The class extends Sprite, registers the embedded font (named "ugc.<id>")
// when constructed, and exposes it through a static getFont().
function compileFontSwf(fontBuffer, id, ext) {
	return new Promise((resolve, reject) => {
		const tmpDir = fs.mkdtempSync(pathModule.join(os.tmpdir(), "font-build-"));
		const className = `FontFileCustom${id}`;
		const asPath = pathModule.join(tmpDir, `${className}.as`);
		const swfPath = pathModule.join(tmpDir, `${id}.swf`);
		const cleanup = () => { try { rimraf(tmpDir); } catch (e) {} };

		fs.writeFileSync(pathModule.join(tmpDir, `font.${ext}`), fontBuffer);
		fs.writeFileSync(asPath, `package
{
	import flash.display.Sprite;
	import flash.text.Font;

	[SWF(width="500", height="375", backgroundColor="#ffffff", frameRate="24")]
	public class ${className} extends Sprite
	{
		[Embed(source="font.${ext}",
			   fontName="ugc.${id}",
			   mimeType="application/x-font",
			   embedAsCFF="false")]
		public static const EmbeddedFont:Class;

		public function ${className}()
		{
			super();
			Font.registerFont(EmbeddedFont);
		}

		public static function getFont():Class
		{
			return EmbeddedFont;
		}
	}
}
`);

		const args = [
			`-Dapplication.home=${FLEX_HOME}`,
			"-jar", pathModule.join(FLEX_HOME, "lib", "mxmlc.jar"),
			`+flexlib=${pathModule.join(FLEX_HOME, "frameworks")}`,
			"-static-link-runtime-shared-libraries=true",
			"-output", swfPath,
			asPath
		];
		execFile(JAVA_PATH, args, { timeout: 60000, cwd: tmpDir, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
			try {
				if (err) throw new Error(stderr || stdout || err.message);
				resolve(fs.readFileSync(swfPath));
			} catch (e) {
				reject(e);
			} finally {
				cleanup();
			}
		});
	});
}

// Renders a preview PNG for an uploaded font, the same way the video-prop
// path above generates its screenshot via ffmpeg. Actual rendering
// (opentype.js + sharp) happens in font-thumbnail-worker.js, run as a
// genuine `node` subprocess rather than in-process - sharp's native
// libvips binding crashes with a SIGABRT if it runs inside Electron's
// bundled Node, since that has a different ABI than the one sharp's
// prebuilt binary was compiled against. Set NODE_BIN_PATH if plain
// `node` isn't what's on PATH in your environment.
const NODE_BIN_PATH = process.env.NODE_BIN_PATH || "node";
const FONT_THUMB_WORKER = pathModule.join(__dirname, "font-thumbnail-worker.js");

function generateFontThumbnail(fontBuffer, outPath, sampleText = "Aa") {
	return new Promise((resolve, reject) => {
		const tmpDir = fs.mkdtempSync(pathModule.join(os.tmpdir(), "font-thumb-"));
		const tmpFontPath = pathModule.join(tmpDir, "source-font");
		const cleanup = () => { try { rimraf(tmpDir); } catch (e) {} };

		fs.writeFileSync(tmpFontPath, fontBuffer);

		execFile(NODE_BIN_PATH, [FONT_THUMB_WORKER, tmpFontPath, outPath, sampleText], { timeout: 20000 }, (err, stdout, stderr) => {
			cleanup();
			if (err) return reject(new Error(stderr || stdout || err.message));
			resolve();
		});
	});
}
module.exports = function (req, res, url) {
	if (req.method != "POST") return;
	switch (url.pathname) {
		case "/ajax/saveUserProp": { // asset uploading (legacy)
			new formidable.IncomingForm().parse(req, async (e, f, files) => {
				try {
					if (e) res.end(JSON.stringify({suc: false, msg: e}));
					else if (!files) {
						res.end(JSON.stringify({
							suc: false,
							msg: "Please choose a file to upload"
						}));
					} else if (!f) {
						res.end(JSON.stringify({
							suc: false,
							msg: "File upload failed. Missing one or more fields."
						}));
					} else {
						const db = DB.get();
						const id = fUtil.generateId();
						console.log("subtype =", f.subtype);
						// Normalise subtype: legacy template sends "Video" (capital V), lowercase it
						const rawSubtype = (f.subtype || "").toLowerCase();
						let type = rawSubtype == "soundeffect" || rawSubtype == "voiceover" || rawSubtype == "bgmusic" ? "sound" : rawSubtype || "font";
						const file = files.file || files.import;
						const path = file.path || file.filepath;
						const name = file.name || file.originalFilename;
						const dot = name.lastIndexOf(".");
						const ext = name.substr(dot + 1).toLowerCase();
						const folder = process.env.ASSET_FOLDER;

						// Handle video uploads first: convert to FLV and respond immediately
						if (fileTypes.video[ext]) {
							const assetId = fUtil.generateId();
							const oldPath = pathModule.join(folder, `${assetId}.mp4`);
							const newPath = pathModule.join(folder, `${assetId}.flv`);
							fs.copyFileSync(path, oldPath);
							let aId;
							let videoMeta;
							await new Promise((resolve, reject) => {
								ffmpeg.ffprobe(oldPath, (err, data) => {
									if (err) return reject(err);
									ffmpeg(oldPath)
										.output(newPath)
										.on("end", () => {
											videoMeta = {
												type: "prop",
												width: data.streams[0].width,
												height: data.streams[0].height,
												subtype: "video",
												title: name.substring(0, name.lastIndexOf(".")),
												ext: "flv",
												ptype: "placeable",
												tId: "ugc"
											};
											const converted = fs.readFileSync(newPath);
											aId = asset.save(converted, videoMeta);
											const dbNow = DB.get();
											const assetInfo = dbNow.assets.find(v => v.id === aId);
											if (assetInfo) {
												assetInfo.enc_asset_id = `${aId}.flv`;
												assetInfo.id = `${aId}.flv`;
												DB.save(dbNow);
											}
											ffmpeg(oldPath)
												.screenshots({
													timestamps: ["0"],
													filename: `${aId}.png`,
													folder
												})
												.on("end", resolve)
												.on("error", reject);
										})
										.on("error", reject)
										.run();
								});
							});
							fs.unlinkSync(oldPath);
							try { fs.unlinkSync(newPath); } catch(_) {}
							fs.unlinkSync(path);
							const videoAssetId = `${aId}.flv`;
							const videoInfo = {
								suc: true,
								id: videoAssetId,
								asset_type: "prop",
								filename: name,
								asset_data: {
									id: videoAssetId,
									enc_asset_id: videoAssetId,
									themeId: "ugc",
									type: "prop",
									subtype: "video",
									title: videoMeta.title,
									published: "",
									share: { type: "none" },
									tags: "",
									file: videoAssetId,
									signature: "",
									width: videoMeta.width,
									height: videoMeta.height
								}
							};
							res.end(JSON.stringify(videoInfo));
							return;
						}

						const newName = `${id}.${ext}`;
						const buffer = fs.readFileSync(path);
						fs.writeFileSync(`${folder}/${newName}`, buffer);
						const info = {
							suc: true,
							// gives meta for the importer js file to read
							id: newName,
							asset_type: type,
							filename: name,
							asset_data: {
								id,
								enc_asset_id: id,
								themeId: "ugc",
								type,
								subtype: type != "sound" ? 0 : rawSubtype || 0,
								title: name,
								published: "",
								share: {
									type: "none"
								},
								tags: "",
								file: newName,
								signature: ""
							}
						}
						switch (type) {
						case "prop": {
							if (f.redirect && !fileTypes.prop[ext]) {
								res.statusCode = 302;
								res.setHeader(
									"Location",
									`/error?err=File Type (${ext}) is not supported for prop importing.`
								);
								res.end();
								return;
							}
							const propMeta = {
								type: "prop",
								subtype: 0,
								title: name.substring(0, name.lastIndexOf(".")),
								ext,
								ptype: "placeable",
								tId: "ugc"
							};
							asset.save(buffer, propMeta);
							break;
						}
						case "sound": {
							await new Promise((resolve, rej) => {
								mp3Duration(buffer, (e, d) => {
									info.asset_data.duration = 1e3 * d;
									info.asset_data.downloadtype = "progressive";
									resolve();
								});
							})
							break;
						} default: {
							info.thumbnail = `/assets/${newName}`;
							break;
						} 
						}
						db.assets.unshift(info.asset_data);
						DB.save(db);
						res.end(JSON.stringify(info));
						fs.unlinkSync(path);
					}
				} catch (e) {
					console.log(e);
					res.end(JSON.stringify({
						suc: false, 
						msg: "File Upload Failed. Please check your command prompt for more details."
					}));
				}
			});
			return true;
		} case "/api/asset/upload": { // asset uploading
			new formidable.IncomingForm().parse(req, async (e, f, files) => {
				const path = files.import.path || files.import.filepath, buffer = fs.readFileSync(path);
				let type = f.type, subtype;
				if (f.type == "soundeffect" || f.type == "voiceover" || f.type == "bgmusic") type = "sound";
				subtype = f.subtype || f.type;
				const name = files.import.name || files.import.originalFilename;
				const ext = name.substring(name.lastIndexOf(".") + 1);
				let meta;
				switch (type) {
					case "sound": {
						if (f.redirect && !fileTypes.sound[ext]) {
							res.statusCode = 302;
							res.setHeader("Location", `/error?err=File Type (${ext}) is not supported for sound importing. please pick a different file type in order to do sound importing.`);
							res.end();
							return;
						}
						await new Promise((resolve, rej) => {
							mp3Duration(buffer, (e, duration) => {
								if (e || !duration) return;
								meta = {
									signature: "",
									type: "sound",
									subtype,
									title: name.substring(0, name.lastIndexOf(".")),
									duration: 1e3 * duration,
									ext: ext,
									tId: "ugc",
									downloadtype: "progressive"
								};
								asset.save(buffer, meta);
								resolve();
							});
						});
						break;
					} case "watermark": { 
						if (!fileTypes.watermark[ext]) { // ico or svg is not supported and will never be.
							res.statusCode = 302;
							res.setHeader("Location", `/error?err=File Type (${ext}) is not supported. even if we supported that type, it would not work correctly on the actual lvm.`);
							res.end();
						} else {
							try { 
								wm.save(buffer, ext);
							} catch (e) { 
								console.log(e); 
							}
							res.statusCode = 302;
							res.setHeader("Location", "/");
							res.end();
						}
						break;
					} case "prop": {
					if (fileTypes.video[ext]) {
					const assetId = fUtil.generateId();
					const folder = process.env.ASSET_FOLDER;

					const oldPath = pathModule.join(folder, `${assetId}.mp4`);
					const newPath = pathModule.join(folder, `${assetId}.flv`);

					fs.copyFileSync(path, oldPath);

					let aId;

					await new Promise((resolve, reject) => {
						ffmpeg.ffprobe(oldPath, (err, data) => {

							if (err) return reject(err);
							ffmpeg(oldPath)
								.output(newPath)
								.on("end", () => {
									meta = {
										type: "prop",
										width: data.streams[0].width,
										height: data.streams[0].height,
										subtype: "video",
										title: name.substring(0, name.lastIndexOf(".")),
										ext: "flv",
										ptype: "placeable",
										tId: "ugc"
									};
									const converted = fs.readFileSync(newPath);
									aId = asset.save(converted, meta);
									const db = DB.get();
									const assetInfo = db.assets.find(v => v.id === aId);

									if (assetInfo) {
										assetInfo.enc_asset_id = `${aId}.flv`;
										assetInfo.id = `${aId}.flv`;
										DB.save(db);
									}

									ffmpeg(oldPath)
										.screenshots({
											timestamps: ["0"],
											filename: `${aId}.png`,
											folder
										})
										.on("end", resolve)
										.on("error", reject);
								})
								.on("error", reject)
								.run();
						});
					});

					fs.unlinkSync(oldPath);
					fs.unlinkSync(newPath);

					break;
				}

				if (f.redirect && !fileTypes.prop[ext]) {
					res.statusCode = 302;
					res.setHeader(
						"Location",
						`/error?err=File Type (${ext}) is not supported for prop importing.`
					);
					res.end();
					return;
				}

				meta = {
					type: "prop",
					subtype: 0,
					title: name.substring(0, name.lastIndexOf(".")),
					ext,
					ptype: "placeable",
					tId: "ugc"
				};

				asset.save(buffer, meta);
				break;
					} case "bg": {
						if (f.redirect && !fileTypes.bg[ext]) {
							res.statusCode = 302;
							res.setHeader("Location", `/error?err=File Type (${ext}) is not supported for background importing. please pick a different file type in order to do background importing.`);
							res.end();
							return;
						}
						meta = {
							type: "bg",
							subtype: 0,
							title: name.substring(0, name.lastIndexOf(".")),
							ext: ext,
							tId: "ugc"
						}
						asset.save(buffer, meta);
						break;
					} case "font": {
						const fontExt = ext.toLowerCase();
						if (!fileTypes.font[fontExt]) {
							if (!f.redirect) {
								res.end(JSON.stringify({status: "error", suc: false, msg: "Only TTF and OTF fonts are supported"}));
								return;
							}
							res.statusCode = 302;
							res.setHeader("Location", `/error?err=File Type (${ext}) is not supported for font importing. please pick a different file type in order to do font importing.`);
							res.end();
							return;
						}
						meta = {
							type: "font",
							subtype: 0,
							title: name.substring(0, name.lastIndexOf(".")),
							ext: fontExt,
							ptype: "placeable",
							tId: "ugc"
						}
						asset.save(buffer, meta);
						// asset.save() fills in meta.id above. FontManager.createFontModel()
						// (called immediately client-side from this very response, before any
						// reload) reads fontPath into FontModel.fontPathURI - same field the
						// reloaded /goapi/getUserFontList/ list needs, so keep both in sync.
						meta.fontPath = `/assets/${meta.id}.swf`;
						meta.fontCffPath = meta.fontPath;
						meta.published = true;

						try {
							await generateFontThumbnail(buffer, `./_ASSETS/${meta.id}.png`);
							meta.trayImage = `/assets/${meta.id}.png`;
							meta.listImage = meta.trayImage;
						} catch (thumbErr) {
							// Some uploaded files (e.g. unusual/corrupt font data) opentype.js
							// can't parse. Don't fail the whole import over a missing thumbnail.
							console.error("font thumbnail generation failed:", thumbErr);
						}

						try {
							const swfBuffer = await compileFontSwf(buffer, meta.id, fontExt);
							fs.writeFileSync(`./_ASSETS/${meta.id}.swf`, swfBuffer);
						} catch (compileErr) {
							console.error("font swf compilation failed:", compileErr);
							// Remove the record and files so a broken font is not listed.
							asset.delete(meta.id);
							res.end(JSON.stringify({
								status: "error",
								suc: false,
								msg: "Font compilation failed: " + compileErr.message
							}));
							return;
						}
						break;
					}
				}
				fs.unlinkSync(path);
				if (f.type != "watermark") {
					if (!f.redirect) res.end(JSON.stringify({status: "ok", data: meta}));
					else {
						res.statusCode = 302;
						res.setHeader("Location", "/");
						res.end();
					}
				}
			});
			return true;
		} case "/ajax/getAssetFontStatus": {
			async function YugandarCantCodeShit() {
				const zip = nodezip.unzip(fs.readFileSync(`./_ASSETS/${url.query.assetId}`));
				const bareId = url.query.assetId.split(".zip")[0];
				let thumbnail;
				for (const filename in zip) {
					const buffer = await stream2buffer(zip[filename].toReadStream());
					if (filename.endsWith(".swf")) {
						// The compiled/playable font SWF. Written flat to ./_ASSETS/<id>.swf
						// on disk - served back out over HTTP via /assets/<id>.swf (thumb.js),
						// which is the URL FontModel.fontPathURI actually needs to be.
						fs.writeFileSync(`./_ASSETS/${bareId}.swf`, buffer);
					} else if (filename.endsWith("flag.png")) {
						// Thumbnail. Every other asset type (see database.json: char, bg,
						// video prop, etc.) stores its thumbnail flat as exactly "<id>.png"
						// directly in the asset folder - no subfolder, no filename suffix.
						// thumb.js's /assets/ handler only ever reads the last URL path
						// segment straight out of ./_ASSETS/, so anything nested or
						// suffixed is unreachable regardless of where it's written.
						fs.writeFileSync(`./_ASSETS/${bareId}.png`, buffer);
						thumbnail = `/assets/${bareId}.png`;
					} else if (filename.endsWith(".otf")) {
						fs.writeFileSync(`./_ASSETS/${bareId}.otf`, buffer);
					}
				}
				const db = DB.get();
				const info = db.assets.find(i => i.id == bareId);
				if (!info) {
					res.statusCode = 404;
					res.end(JSON.stringify({ suc: false, status: "error", msg: "asset record not found for " + bareId }));
					return;
				}
				info.trayImage = thumbnail
				DB.save(db);
				res.end(JSON.stringify({
					suc: true,
					status: "completed",
					asset_data: info
				}))
			}
			YugandarCantCodeShit();
			return true;
		} default: return;
	}
	function stream2buffer(r) {
		return new Promise((res, rej) => {
			const buffers = [];
			r.on("data", b => buffers.push(b)).on("end", () => res(Buffer.concat(buffers)));
		})
	}
}
