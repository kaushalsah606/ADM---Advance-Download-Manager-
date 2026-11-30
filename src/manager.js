'use strict';
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const secretsLib = require('./secrets');
const netbind = require('./netbind');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { Download } = require('./download');
const { VideoDownload } = require('./videodownload');
const { GalleryDownload } = require('./gallerydownload');
const video = require('./video');
const youtube = require('./youtube');
const links = require('./links');
const ftpLib = require('./ftp');
const pkgLib = require('./packages');
const cnlLib = require('./clicknload');
const debrid = require('./debrid');
const power = require('./power');
/** A file name from a video or page title: no characters Windows refuses, no extension, at most 150 characters. */
const videoName = s => String(s || '').replace(/\.(mp4|mkv|webm|m4a|mp3|opus|flac|ogg|mov)$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
const VIDEO_EXTS = ['mp4', 'mkv', 'webm', 'm4a', 'mp3', 'opus', 'flac', 'ogg', 'mov'];
const { Limiter } = require('./limiter');
const U = require('./util');
const hls = require('./hls');
const dash = require('./dash');
const rtmpLib = require('./rtmp');
const metalink = require('./metalink');
const torrent = require('./torrent');
const checksumLib = require('./checksum');
const siteRules = require('./siterules');
const extractLib = require('./extract');
const folderLib = require('./folder');
const hub = require('./hub');
const upnp = require('./upnp');
const natpmp = require('./natpmp');
const { Lpd } = require('./lpd');
const blocklistLib = require('./blocklist');
const fileassoc = require('./fileassoc');
const rssLib = require('./rss');
const { ForegroundWatcher, isOtherApp } = require('./foreground');

const DL_ROOT = process.env.ADM_DOWNLOAD_ROOT || path.join(os.homedir(), 'Downloads'); // every file goes straight into the Downloads folder // the environment variable is for tests

const sameDir = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const defaultCategories = () => [
  { id: 'general', name: 'General', exts: [], dir: DL_ROOT },
  { id: 'compressed', name: 'Compressed', exts: 'zip rar 7z gz tgz tar bz2 tbz2 xz txz zst lz lzma lzh z ace arj cab iso img jar war'.split(' '), dir: DL_ROOT },
  { id: 'documents', name: 'Documents', exts: 'doc docx docm dot dotx pdf xls xlsx xlsm ods ppt pptx pps ppsx odp odt rtf txt md csv tsv json xml yaml yml epub mobi azw3 djvu chm ps tex log'.split(' '), dir: DL_ROOT },
  { id: 'images', name: 'Images', exts: 'jpg jpeg jfif png gif webp avif heic heif bmp tif tiff ico svg psd ai eps raw cr2 nef arw dng'.split(' '), dir: DL_ROOT },
  { id: 'music', name: 'Music', exts: 'mp3 wav flac aac ogg oga opus m4a m4b wma aif aiff ape alac mka mid midi amr'.split(' '), dir: DL_ROOT },
  { id: 'programs', name: 'Programs', exts: 'exe msi msu msix msixbundle appx appxbundle dmg pkg apk xapk aab ipa deb rpm appimage snap flatpak bat cmd ps1 sh run'.split(' '), dir: DL_ROOT },
  { id: 'video', name: 'Video', exts: 'mp4 mkv avi mov wmv flv f4v webm mpg mpeg mpe m4v 3gp 3g2 ts mts m2ts vob ogv rm rmvb asf divx'.split(' '), dir: DL_ROOT },
];
// categories added to the defaults later; inserted once into saved category lists (a category the user deletes stays deleted)
const CATEGORY_ADDITIONS = [{ version: 2, id: 'images', after: 'documents' }];
const CATEGORY_VERSION = 2;

const defaultQueues = () => [
  { id: 'main', name: 'Main download queue', type: 'download', parallel: 2, startAt: '', stopAt: '', days: [0, 1, 2, 3, 4, 5, 6],
    periodMinutes: 0, maxRetries: 0, onDone: { exit: false, shutdown: false, sleep: false, force: false, hangup: false, command: '' }, scheduled: false },
  { id: 'sync', name: 'Main synchronization queue', type: 'sync', parallel: 2, startAt: '', stopAt: '', days: [0, 1, 2, 3, 4, 5, 6],
    periodMinutes: 60, maxRetries: 0, onDone: { exit: false, shutdown: false, command: '' }, scheduled: false },
];

const defaultSettings = () => ({
  updates: { check: true, repo: 'kaushalsah606/Advance-Download-Manager-ADM-', apiBase: '' }, // apiBase: test hook, empty = GitHub
  maxConnections: 16,         // parallel connections per download (1-32); 16 saturates most links
  autoTune: true,             // find the best number of connections by measuring the speed (see src/tuner.js); false = the fixed ramp-up
  turbo: false,               // Turbo mode: no speed limits, up to turboConnections connections opened at once
  turboConnections: 32,       // connections used in Turbo mode (2-64)
  minSplitBytes: 64 * 1024,   // do not split segments smaller than 2x this
  maxSegmentErrors: 12,
  rampMs: 500,                // min. time between opening more connections (normal mode)
  ffmpeg: 'ffmpeg',           // used to merge DASH video + audio (string, or [exe, ...args-prefix])
  gentleRamp: false,          // slower 2->3, 4->6, 6->8 ramp instead of doubling
  debrid: { service: '', apiKey: '', login: '', password: '', hosts: debrid.DEFAULT_HOSTS, auto: true }, // a debrid account for file-host links (Options > Site Logins)
  dns: { provider: 'system', transport: 'https', nextdnsId: '', custom: '', fallback: true }, // Options > Connection > DNS: who looks up the names of download servers
  keepAwake: true,            // the computer does not go to sleep while downloads run (the display may still turn off)
  clickNLoad: true,           // accept links from link sites on 127.0.0.1:9666 (asks once per site; links open in the link grabber, never straight away)
  clickNLoadSites: [],        // [{ host, allow }] remembered answers
  linkCheck: true,            // Download all links: check whether each link is online first (offline ones are unticked)
  rejectHtmlForFiles: true,   // a text/html answer for a .zip/.exe/... link is an error page, not the file 
  browserHeaders: true,       // Accept-Language, Accept-Charset: *, Origin (derived from the referer) like a browser
  ftpsSelfSigned: false,      // accept FTPS servers whose certificate is self-signed (otherwise the certificate must be valid)
  browserTls: false,          // TLS hello with a browser's cipher suites and curves for every https download (also per site in Site rules, and tried by itself after a 403)
  followPages: true,          // a web page instead of the file: follow its meta refresh, Google Drive's virus-scan form, or its "click here" download link
  verifyOverlap: true,        // compare 64 overlapping bytes at resume points and segment boundaries (corruption guard)
  smartSplit: true,           // do not split a part its connection finishes sooner than a new connection could start (small files: one request)
  siteRules: [],             // [{pattern, userAgent, headers, connections, proxy, proxyUser, proxyPass}] see src/siterules.js
  autoExtract: false,         // extract zip / tar / gz (7z, rar through 7-Zip) into a folder when they finish downloading
  extractDelete: false,       // ... and delete the archive afterwards
  sevenZipPath: '',           // 7z.exe, when it is not in the usual place
  hubApi: {},                 // test hook: { githubApi, githubWeb, hfWeb } (empty = the real sites)
  takeOverStuck: true,        // a free connection takes the part of one still waiting for its first byte after 2x the server's first-byte time
  shedSlow: true,           // reconnect a connection far slower than the others (under 1/4 of their median after 2 s)
  sparseFiles: true,          // big part files are sparse on Windows: no zero-filling freeze when a connection writes far into the file
  timeoutMs: 30000,
  retryIntervalMs: 30000,     // retry a lone failed file every 30 s
  ignoreModTime: false,
  speedLimit: 0,              // bytes / s for the global Speed Limiter
  limiterOn: true,            // Downloads > Speed Limiter > Turn on/off
  otherAppsLimit: { enabled: false, speedLimit: 512 * 1024 }, // slower (bytes / s) while the user works in another program
  sftpKeyFile: '',            // private key (OpenSSH / PEM) for SFTP public-key login
  torrentPeers: 50,           // peer connections per torrent
  apiKey: '',                 // optional key other programs can send (X-API-Key / Bearer) instead of the app's own token
  torrentDht: true,           // find torrent peers through the Mainline DHT as well as trackers (never for private torrents)
  torrentSeedMinutes: 0,      // keep sharing a finished torrent for this many minutes (0 = download only)
  torrentListenPort: 6881,    // TCP port for peers that connect to us while seeding (another one is used if it is taken)
  torrentUploadKBps: 0,       // upload speed limit for all torrents together, KB/s (0 = unlimited), while downloading and sharing
  torrentSeedRatio: 0,        // stop sharing a finished torrent once it has sent this many times its size (0 = no ratio limit)
  torrentUploadWhileDownloading: true, // send pieces we have to peers while downloading (tit-for-tat: peers then send us more)
  torrentOwnTrackers: '',     // the user's own trackers, one a line: every public torrent also asks them
  torrentPublicTrackers: false, // also ask the trackers of a public list (fetched once a day) for public torrents
  torrentPublicTrackersUrl: '', // that list's address (empty = ngosang/trackerslist's best trackers)
  torrentAllowLocal: false,   // contact trackers and peers on this computer or the local network (off: never)
  torrentUpnp: true,          // ask the router (UPnP) to forward the torrent port while torrents run
  torrentUtp: true,           // uTP: BitTorrent over UDP beside TCP (TCP first, uTP when TCP does not answer within a second)
  torrentEncryption: 'prefer', // peer connections: 'prefer' (encrypted, plain with peers that have no encryption), 'require', 'off'
  torrentSocks: false,        // torrents through the SOCKS5 proxy of Options → Proxy (uTP, UDP trackers, DHT, local discovery and incoming connections off)
  torrentLpd: true,           // local peer discovery: find computers on the local network that have the same torrent
  torrentBlocklist: '',       // an IP blocklist's address (P2P / eMule .dat, gzipped too): peers in it are refused; fetched again every 7 days
  openTorrentLinks: false,    // Windows: open magnet links and .torrent files with this app
  torrentLanTest: null,       // test hook: { upnpTarget: {host, port}, natpmpGateway: {host, port}, lpdListenPort, lpdSendTo: {host, port} }
  limiterOnStartup: true,     // "Always turn on the speed limiter at startup"
  quota: { enabled: false, bytes: 0, windowMs: 3600000 },
  // none | system | manual; per-protocol proxies; SOCKS used only for protocols without their own proxy
  proxy: { mode: 'none', pacUrl: '', http: { host: '', port: 8080, user: '', pass: '' }, https: { host: '', port: 8080, user: '', pass: '' },
    ftp: { host: '', port: 8080, user: '', pass: '' }, socks: { host: '', port: 1080, user: '', pass: '', version: 5 }, bypass: [] },
  siteLogins: [],             // [{pattern, user, pass}]
  adapter: { name: '', killSwitch: true }, // network adapter binding: '' = any (the system decides); kill switch: nothing is sent while it is down
  secretStore: 'system',      // 'system': passwords and keys in Windows Credential Manager / the macOS Keychain / the Secret Service; 'file': in this settings file
  exceptions: [],             // [{pattern, connections}]  per-server connection caps
  noTakeoverSites: [],        // "Don't start downloading automatically from the following sites"
  excludeAddresses: [         // ... and addresses (wildcards). Starter set; extend as needed
    '*/sounds/*.mp3', '*://*.gstatic.com/*/sounds/*', '*://*.download.windowsupdate.com/*', '*/audio/*.ogg',
  ],
  // default "automatically start downloading" extensions
  // (images and text are left out on purpose: the capture proxy checks this list against every page resource)
  fileTypes: ('3gp 7z aac ace aif apk arj asf avi bin bz2 doc docx exe flv gz gzip img iso lzh m4a m4v mkv mov mp3 mp4 mpa mpe mpeg mpg msi msu ogg ogv pdf plj pps ppt qt ra rar rm rmvb sea sit sitx tar tif tiff wav wma wmv z zip ' +
    'xls xlsx pptx odt ods odp rtf epub mobi djvu tgz xz txz zst lz cab jar dmg pkg deb rpm appimage msix appx xapk ipa flac opus ape webm 3g2 m2ts mts vob torrent').split(' '),
  // browser downloads of ANY file type are taken over (pdf, txt, images, ...). Excluded sites / addresses still apply.
  // Off: only the file types and MIME types listed here are taken over.
  captureAllTypes: true,
  // MIME types recognised as media/downloads
  mediaTypes: ['video/mp4', 'video/webm', 'video/x-flv', 'video/flv', 'video/mpeg', 'video/quicktime', 'video/x-msvideo', 'video/x-ms-wmv',
    'video/x-ms-asf', 'video/x-m4v', 'video/MP2T', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/x-wav', 'audio/wav',
    'audio/x-ms-wma', 'application/vnd.apple.mpegurl', 'application/x-mpegURL', 'application/dash+xml', 'application/zip', 'application/x-rar-compressed',
    'application/x-msdownload', 'application/x-msi', 'application/pdf', 'application/x-gzip', 'application/x-tar',
    'application/x-7z-compressed', 'application/vnd.rar', 'application/x-bzip2', 'application/x-xz', 'application/zstd', 'application/x-iso9660-image',
    'application/vnd.android.package-archive', 'application/x-apple-diskimage', 'application/vnd.debian.binary-package', 'application/x-rpm',
    'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/epub+zip', 'application/x-bittorrent',
    'audio/flac', 'audio/ogg', 'audio/aac', 'video/x-matroska', 'video/3gpp'],
  // Dial Up / VPN (Windows RAS phone-book entry); connected on demand with redial
  dialup: { enabled: false, entry: '', user: '', pass: '', redialAttempts: 3, redialSeconds: 10 },
  captureProxy: { enabled: false, port: 6801 }, // user-mode capture proxy (plain HTTP), see src/captureproxy.js
  trayIcon: true,             // Windows notification-area icon (started by the launcher)
  userAgent: '',
  onCompleteCommand: '',      // virus scanner: file path is appended unless args contain {file}
  onCompleteArgs: '',
  tempDir: '',                // "Temporary directory" for file parts
  setFileDate: true,          // "Set file creation date as provided by the server"
  partExtension: '.part',     // extension of unfinished files (next to the destination); downloads started earlier keep their own
  checkDiskSpace: true,       // refuse to start when the known file size does not fit on the disk
  duplicatePolicy: 'ask',     // ask | number | overwrite | resume   ("Duplicate download link")
  addOnly: false,             // "Do not start downloading, only add files to the queue"
  clipboardMonitor: false,    // browser page only: automatically start downloading URLs placed on the clipboard
  video: { cookiesBrowser: '', ytdlpPath: '', ffmpegPath: '', gallerydlPath: '', concurrentFragments: 8, maxHeight: 0, autoUpdate: true, lastUpdateCheck: 0, prefixPageTitle: false }, // "Download this video" (yt-dlp + FFmpeg); maxHeight 0 = best
  confirmDownloads: true,     // captured downloads (browser, clipboard, capture proxy) open the "Download File Info" dialog first instead of starting silently
  completeDialog: true,       // show the "Download complete" window when a download finishes (off: a short notice in the corner instead)
  clipboardOffer: true,       // native app: offer (never auto-start) to download links copied to the clipboard
  addButtonsText: true,       // the toolbar's Add URL and Add Torrent buttons show their text (off: icons only)
  systemCapture: false,       // Windows: route plain-HTTP downloads of every app through the capture proxy (see src/syscapture.js)
  pairedExtensions: [],       // browser extensions the user has allowed to connect: [{ origin, name, browser, since }]
  sounds: { complete: true, error: true },
  grabberFilters: [
    { name: 'Pictures', mask: 'jpg,jpeg,png,gif,bmp,webp' }, { name: 'Video', mask: 'mp4,mkv,avi,mov,wmv,flv,webm,mpg' },
    { name: 'Audio', mask: 'mp3,wav,flac,aac,ogg,m4a,wma' }, { name: 'Documents', mask: 'pdf,doc,docx,xls,xlsx,ppt,pptx,txt' },
    { name: 'Archives', mask: 'zip,rar,7z,gz,tar,iso' }, { name: 'Programs', mask: 'exe,msi,apk,dmg' },
  ],
  grabberTemplates: [],       // user templates saved from the wizard
});

/** Deep-merge saved/posted settings over the defaults so partial or legacy objects never break the UI. */
/** The form of a download that started from a submitted form: { body (up to 1 MB), type }. */
function cleanPost(p) {
  if (!p || typeof p.body !== 'string' || p.body.length > 1024 * 1024) return null;
  const type = typeof p.type === 'string' && /^(application\/x-www-form-urlencoded|multipart\/form-data; ?boundary=[\w'()+,./:=?-]{1,70}|text\/plain)(;.*)?$/i.test(p.type) ? p.type : 'application/x-www-form-urlencoded';
  return { body: p.body, type };
}
/** The browser's proxy as the extension read it -> a proxy setting for this download, or null (direct / not passed). */
function cleanBrowserProxy(p) {
  if (!p || typeof p !== 'object') return null;
  const one = x => (x && typeof x.host === 'string' && /^[\w.:[\]-]{1,253}$/.test(x.host) && +x.port > 0 && +x.port < 65536 ? { host: x.host.replace(/^\[|\]$/g, ''), port: +x.port, user: '', pass: '' } : null);
  const none = { host: '', port: 0, user: '', pass: '' };
  const http = one(p.http), https = one(p.https) || http, socks = one(p.socks);
  if (!http && !https && !socks) return null;
  return { mode: 'manual', http: http || none, https: https || none, ftp: none, socks: socks ? { ...socks, version: +p.socksVersion === 4 ? 4 : 5 } : { ...none, version: 5 }, bypass: Array.isArray(p.bypass) ? p.bypass.filter(x => typeof x === 'string').slice(0, 100) : [] };
}

function normalizeSettings(raw) {
  const d = defaultSettings();
  const s = { ...d, ...(raw || {}) };
  const obj = (def, v) => ({ ...def, ...(v && typeof v === 'object' && !Array.isArray(v) ? v : {}) });
  s.pairedExtensions = (Array.isArray(s.pairedExtensions) ? s.pairedExtensions : []).filter(p => p && typeof p.origin === 'string' && /^(chrome|moz|edge)-extension:\/\//.test(p.origin))
    .map(p => ({ origin: p.origin, name: String(p.name || 'Browser extension').slice(0, 60), browser: String(p.browser || '').slice(0, 20), since: +p.since || Date.now() }));
  s.systemCapture = s.systemCapture === true;
  s.confirmDownloads = s.confirmDownloads !== false;
  s.completeDialog = s.completeDialog !== false;
  s.video = obj(d.video, s.video);
  s.dns = obj(d.dns, s.dns);
  if (!['system', 'cloudflare', 'google', 'quad9', 'adguard', 'nextdns', 'custom'].includes(s.dns.provider)) s.dns.provider = 'system';
  if (!['https', 'tls', 'plain'].includes(s.dns.transport)) s.dns.transport = 'https';
  s.debrid = obj(d.debrid, s.debrid);
  if (!['', 'realdebrid', 'alldebrid', 'premiumize', 'torbox', 'megadebrid'].includes(s.debrid.service)) s.debrid.service = '';
  s.debrid.hosts = (Array.isArray(s.debrid.hosts) ? s.debrid.hosts : String(s.debrid.hosts || '').split(/[\s,]+/)).map(h => String(h).trim()).filter(Boolean).slice(0, 500);
  s.video.cookiesBrowser = /^(edge|chrome|firefox|brave|opera|vivaldi|chromium)$/.test(s.video.cookiesBrowser) ? s.video.cookiesBrowser : '';
  s.video.concurrentFragments = Math.max(1, Math.min(32, Math.round(+s.video.concurrentFragments) || 8));
  s.video.maxHeight = Math.max(0, Math.round(+s.video.maxHeight) || 0);
  s.video.autoUpdate = s.video.autoUpdate !== false;
  s.video.prefixPageTitle = s.video.prefixPageTitle === true; // start video file names with the title of the page they were found on
  s.clipboardOffer = s.clipboardOffer !== false;
  s.addButtonsText = s.addButtonsText !== false;
  s.autoTune = s.autoTune !== false;
  s.captureAllTypes = s.captureAllTypes !== false;
  s.turbo = s.turbo === true;
  s.turboConnections = Math.max(2, Math.min(64, Math.round(+s.turboConnections) || d.turboConnections));
  s.quota = obj(d.quota, s.quota);
  s.otherAppsLimit = obj(d.otherAppsLimit, s.otherAppsLimit);
  s.otherAppsLimit.enabled = s.otherAppsLimit.enabled === true;
  s.otherAppsLimit.speedLimit = Math.max(1024, Math.round(+s.otherAppsLimit.speedLimit) || d.otherAppsLimit.speedLimit);
  s.torrentPeers = Math.max(5, Math.min(200, Math.round(+s.torrentPeers) || d.torrentPeers));
  s.apiKey = typeof s.apiKey === 'string' && /^[\x21-\x7e]{8,128}$/.test(s.apiKey.trim()) ? s.apiKey.trim() : '';
  s.torrentDht = s.torrentDht !== false;
  s.torrentSeedMinutes = Math.max(0, Math.min(10080, Math.round(+s.torrentSeedMinutes) || 0));
  s.torrentListenPort = Math.max(1, Math.min(65535, Math.round(+s.torrentListenPort) || d.torrentListenPort));
  s.torrentUploadKBps = Math.max(0, Math.min(1000000, Math.round(+s.torrentUploadKBps) || 0));
  s.torrentSeedRatio = Math.max(0, Math.min(1000, +s.torrentSeedRatio || 0));
  s.torrentUploadWhileDownloading = s.torrentUploadWhileDownloading !== false;
  s.torrentPublicTrackers = s.torrentPublicTrackers === true;
  s.torrentAllowLocal = s.torrentAllowLocal === true;
  s.torrentUpnp = s.torrentUpnp !== false;
  s.torrentUtp = s.torrentUtp !== false;
  s.torrentLpd = s.torrentLpd !== false;
  s.torrentSocks = s.torrentSocks === true;
  s.torrentEncryption = ['prefer', 'require', 'off'].includes(s.torrentEncryption) ? s.torrentEncryption : 'prefer';
  s.secretStore = s.secretStore === 'file' ? 'file' : 'system';
  if (s.updates && String(s.updates.repo || '').toLowerCase() === 'kaushalsah606/adm---advance-download-manager-') s.updates = { ...s.updates, repo: 'kaushalsah606/Advance-Download-Manager-ADM-' }; // the repository was renamed
  s.adapter = { name: s.adapter && typeof s.adapter.name === 'string' ? s.adapter.name.slice(0, 200) : '', killSwitch: !(s.adapter && s.adapter.killSwitch === false) };
  s.openTorrentLinks = s.openTorrentLinks === true;
  s.torrentBlocklist = String(s.torrentBlocklist || '').trim().slice(0, 2000);
  s.torrentOwnTrackers = String(s.torrentOwnTrackers || '').slice(0, 100000);
  s.torrentPublicTrackersUrl = /^https?:\/\//i.test(String(s.torrentPublicTrackersUrl || '').trim()) ? String(s.torrentPublicTrackersUrl).trim() : '';
  s.partExtension = require('./download').sanitizePartExt(s.partExtension);
  s.checkDiskSpace = s.checkDiskSpace !== false;
  s.sftpKeyFile = typeof s.sftpKeyFile === 'string' ? s.sftpKeyFile.trim() : '';
  s.dialup = obj(d.dialup, s.dialup);
  s.sounds = obj(d.sounds, s.sounds);
  const p = s.proxy && typeof s.proxy === 'object' ? s.proxy : {};
  const proxy = { ...d.proxy, ...p };
  for (const k of ['http', 'https', 'ftp', 'socks']) proxy[k] = obj(d.proxy[k], p[k]);
  if (!p.mode) { // legacy single-proxy format {enabled, host, port, user, pass}
    if (p.enabled && p.host) { proxy.mode = 'manual'; const one = { host: p.host, port: p.port || 8080, user: p.user || '', pass: p.pass || '' }; proxy.http = obj(d.proxy.http, one); proxy.https = obj(d.proxy.https, one); } else proxy.mode = 'none';
  }
  proxy.bypass = Array.isArray(proxy.bypass) ? proxy.bypass : [];
  s.proxy = proxy;
  return s;
}

class Manager extends EventEmitter {
  constructor({ dataDir, secretBackend } = {}) {
    super();
    this._secretBackend = secretBackend || null; // tests: a store kept in memory
    this.dataDir = dataDir || path.join(os.homedir(), '.advance-download-manager');
    this.file = path.join(this.dataDir, 'state.json');
    require('./sftp').setKnownHostsFile(path.join(this.dataDir, 'known_hosts.json')); // SFTP host keys are remembered on first use
    require('./hostlimits').setFile(path.join(this.dataDir, 'host_limits.json')); // connections each server allowed when it refused more
    torrent.setDhtNodesFile(path.join(this.dataDir, 'dht_nodes.json')); // DHT nodes that answered, for the next start
    this._torrentNetwork();
    this.settings = defaultSettings();
    this.categories = defaultCategories();
    this.queues = defaultQueues();
    this.projects = [];
    this.downloads = new Map(); // id -> Download
    this.limiter = new Limiter();
    this.runners = new Map();   // queue id -> {stop:false}
    this._saveTimer = null;
    this._lastScheduleKey = new Map();
  }

  /** Stable API token (so a browser extension can be configured once). */
  token() {
    const f = path.join(this.dataDir, 'token');
    try { return fs.readFileSync(f, 'utf8').trim(); } catch { /* create */ }
    const t = crypto.randomBytes(18).toString('hex');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(f, t, { mode: 0o600 });
    return t;
  }

  // ---------- lifecycle / persistence ----------
  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        this.settings = normalizeSettings(s.settings);
        this._secretId = typeof s.secretId === 'string' ? s.secretId : null;
        if (s.categories) this.categories = s.categories.map(c => (c && c.dir && sameDir(c.dir, path.join(os.homedir(), 'Downloads', 'Advance Download Manager', c.name)) ? { ...c, dir: DL_ROOT } : c)); // folders of the old defaults move to the plain Downloads folder; folders you chose stay
        if (s.categories) this._addNewCategories(+s.categoryVersion || 1);
        if (s.queues) this.queues = s.queues;
        this.projects = s.projects || [];
        for (const rec of s.downloads || []) {
          if (rec.status === 'downloading') rec.status = 'paused'; // crashed mid-download; positions are saved
          this._register(rec);
        }
      } catch (e) { console.error('Could not read state, starting fresh:', e.message); }
    }
    this._loadSecrets();
    netbind.configure(this.settings.adapter);
    if (this.settings.limiterOnStartup) this.settings.limiterOn = true; // "Always turn on Speed Limiter on startup"
    this._applyLimiter();
    this._syncForeground();
    this.refreshVideoTools().catch(() => {});
    setTimeout(() => this._autoUpdateVideoEngine().catch(() => {}), 45000).unref();
    this._timers = [
      setInterval(() => this._refreshPac(), 15 * 60 * 1000),
      setInterval(() => this._tick(), 1000),
      setInterval(() => this._adapterTick(), 2000),
      setInterval(() => this._scheduleTick(), 15000),
    ];
    for (const t of this._timers) t.unref();
    this._loadBlocklist();
    torrent.setUtp(this.settings.torrentUtp !== false);
    torrent.setEncryption(this.settings.torrentEncryption);
    this.rss = new rssLib.Rss({ file: path.join(this.dataDir, 'rss.json'), fetch: url => rssLib.fetchFeed(url, { proxy: this.settings.proxy }), add: (it, rule) => this._rssAdd(it, rule) });
    if (this.settings.openTorrentLinks && process.platform === 'win32') { try { fileassoc.register(this._openCommand(), this._openIcon()); } catch { /* shown in Options */ } } // the app's place may have changed (update, portable copy moved)
    return this;
  }

  async shutdown() {
    if (this._awake) { clearInterval(this._awakeTimer); this._awake.set(false); this._awake = null; }
    if (this._sleepTimer) { clearTimeout(this._sleepTimer); this._sleepTimer = null; }
    if (this._cnl) { this._cnl.close(); this._cnl = null; }
    for (const t of this._timers || []) clearInterval(t);
    clearInterval(this._blockTimer);
    if (this.rss) this.rss.stop();
    if (this._fg) { this._fg.stop(); this._fg = null; }
    await this.stopAll();
    this.saveNow();
    await this.flushSecrets();
  }

  // ---------- passwords in the system's password store ----------
  /** Where passwords go: the system store unless the user chose the file (tests use the file unless given a store). */
  _secretsMode() {
    if (this._secretBackend) return this.settings.secretStore === 'file' ? 'file' : 'system';
    if (process.env.ADM_SECRETS === 'file' || (process.env.NODE_TEST_CONTEXT && process.env.ADM_SECRETS !== 'system')) return 'file';
    return this.settings.secretStore === 'file' ? 'file' : 'system';
  }

  _loadSecrets() {
    this._secrets = null; this._secretsBroken = false;
    if (this._secretsMode() !== 'system') return;
    this._secrets = new secretsLib.SecretStore({ backend: this._secretBackend });
    if (!this._secretId) { if (secretsLib.hasSecrets(this.settings)) this.saveNow(); return; } // passwords still in the file: moved now
    try {
      secretsLib.join(this.settings, this._secrets.load(this._secretId));
      if (secretsLib.hasSecrets(this.settings)) this.save();
    } catch (e) {
      // the store can't be read now (keyring locked, no Secret Service): nothing in it is touched; this session's passwords stay in the file
      this._secretsBroken = true;
      console.error('Could not read the password store:', e.message);
    }
  }

  /** The settings as written to the file: without the passwords when they are in the store. */
  _settingsForFile() {
    if (!this._secrets || this._secretsBroken) return { settings: this.settings, secretId: this._secretId || undefined };
    const { clean, secrets } = secretsLib.split(this.settings);
    if (!Object.keys(secrets).length && !this._secretId) return { settings: clean };
    if (!this._secretId) this._secretId = crypto.randomUUID();
    const id = this._secretId;
    this._secrets.save(id, secrets).then(() => {
      if (this._secrets && this._secrets.status.ok === false && !this._secretsBroken) { // the write failed: keep them in the file instead
        this._secretsBroken = true; console.error('Could not write to the password store:', this._secrets.status.error); this.saveNow();
      }
    });
    return { settings: clean, secretId: id };
  }

  /** Options → Site Logins: where passwords are kept. */
  secretStatus() {
    const mode = this._secretsMode();
    const st = this._secrets ? this._secrets.status : null;
    return { mode, chosen: this.settings.secretStore === 'file' ? 'file' : 'system', store: st ? st.store : secretsLib.systemBackend().label, ok: !this._secretsBroken && (!st || st.ok !== false), error: st && st.error || '', inStore: mode === 'system' && !!this._secretId && !this._secretsBroken };
  }

  /** Waits for the password store writes (tests, shutdown). */
  flushSecrets() { return this._secrets ? this._secrets.flush() : Promise.resolve(); }

  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this.saveNow(); }, 1500);
    this._saveTimer.unref();
  }

  saveNow() {
    clearTimeout(this._saveTimer); this._saveTimer = null;
    const fileSettings = this._settingsForFile();
    const data = {
      settings: fileSettings.settings, secretId: fileSettings.secretId, categories: this.categories, categoryVersion: CATEGORY_VERSION, queues: this.queues,
      projects: this.projects.map(({ running, job, _key, ...p }) => p),
      downloads: [...this.downloads.values()].filter(d => !d.rec.private).map(d => d.rec), // private-window downloads are kept out of the saved list
    };
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, this.file);
  }

  _tick() {
    let active = false;
    for (const d of this.downloads.values()) {
      if (d.running) { d.sample(); active = true; this.emit('update', this.view(d)); }
    }
    if (active) this.save();
  }

  // ---------- views ----------
  view(d) {
    const r = d.rec;
    const done = d.downloaded();
    // HLS has no known length up front: estimate it from bytes per segment so far
    const pg = d.progress();
    const size = pg ? pg.size : r.size;
    const left = size != null ? Math.max(0, size - done) : null;
    return {
      id: r.id, url: r.url, fileName: r.fileName, saveDir: r.saveDir, category: r.category, queue: r.queue,
      description: r.description || '', status: r.status, error: r.error, size, sizeEstimated: !!(r.hls || r.dash), kind: r.kind || 'file', resumable: r.resumable,
      done, speed: Math.round(d.speed), conns: d.conns, uploadLimit: r.uploadLimit || 0,
      eta: d.running && d.speed > 1 && left != null ? Math.round(left / d.speed) : null,
      added: r.added, completed: r.completed || null, retryAt: r.retryAt || 0,
      warning: r.warning || '', referer: r.referer || '', authRealm: r.status === 'error' ? r.authRealm : null, lastTry: r.lastTry || 0, speedLimit: r.speedLimit || 0, afterDone: r.afterDone || null,
      segments: r.size && r.segments && !r.hls && !r.dash ? r.segments.map(g => [g.s, g.p, g.e]) : [],
      checksum: r.checksum ? { type: r.checksum.type, origin: r.checksum.origin || 'metalink' } : null, verified: r.verified || null,
      canKeep: !!d.canKeep, keptPartial: !!r.keptPartial,
      archive: r.status === 'complete' && !!extractLib.kindOf(r.fileName) && r.kind !== 'zipfiles' && r.kind !== 'torrent',
      repairable: r.status === 'complete' && /\.zip$/i.test(r.fileName) && !!r.resumable && !r.kind,
      extract: r.extract || null,
      gallery: r.kind === 'gallery' && r.gallery ? { files: r.gallery.files || 0, skipped: r.gallery.skipped || 0 } : null,
      torrent: r.kind === 'torrent' ? { sequential: !!(r.torrent && r.torrent.sequential), firstLast: !(r.torrent && r.torrent.firstLast === false), private: !!(r.torrent && r.torrent.private), hasMeta: !!(r.torrent && r.torrent.info), seeding: !!d._seed, uploaded: r.uploaded || 0, recheck: r.recheck === undefined ? null : r.recheck } : null,
    };
  }

  snapshot() {
    return {
      downloads: [...this.downloads.values()].map(d => this.view(d)),
      categories: this.categories, queues: this.queues.map(q => ({ ...q, running: this.runners.has(q.id) })),
      settings: this.settings, projects: this.projects,
      quotaWaitUntil: this.limiter.waitingUntil,
      pendingPairs: [...(this.pendingPairs ? this.pendingPairs.values() : [])],
      proposals: [...(this.proposals ? this.proposals.values() : [])].map(p => this.proposalView(p)),
      videoRequests: [...(this.videoRequests ? this.videoRequests.values() : [])].map(r => this.videoView(r)),
      videoTools: this.videoToolsInfo(),
    };
  }

  // ---------- "Download this video": yt-dlp reads the video page, the user picks a quality, yt-dlp downloads ----------
  videoToolsInfo() {
    return this._videoTools || { ytdlp: { installed: false, version: '' }, ffmpeg: { installed: false, version: '' }, dir: video.toolsDir(), installing: null, error: '', gallerydl: { installed: false, version: '' }, sizes: { ytdlp: video.SOURCES.ytdlp.approxMB, ffmpeg: video.SOURCES.ffmpeg.approxMB, gallerydl: video.SOURCES.gallerydl.approxMB } };
  }

  async refreshVideoTools() {
    const s = this.settings.video || {};
    const yt = video.resolveTool('yt-dlp', s.ytdlpPath), ff = video.resolveTool('ffmpeg', s.ffmpegPath), gd = video.resolveTool('gallery-dl', s.gallerydlPath);
    const [yv, fv, gv] = await Promise.all([video.toolVersion(yt), video.toolVersion(ff), video.toolVersion(gd)]);
    const prev = this.videoToolsInfo();
    const next = { ytdlp: { installed: !!yt && !!yv, version: yv, path: yt ? yt[0] : '' }, ffmpeg: { installed: !!ff && !!fv, version: fv, path: ff ? ff[0] : '' }, gallerydl: { installed: !!gd && !!gv, version: gv, path: gd ? gd[0] : '' }, dir: video.toolsDir(), installing: prev.installing, error: prev.error, sizes: prev.sizes };
    if (JSON.stringify(next) !== JSON.stringify(prev)) { this._videoTools = next; this.emit('settings'); } else this._videoTools = next;
    return next;
  }

  /** Download and verify yt-dlp and / or FFmpeg. Returns at once; progress is in videoToolsInfo().installing. */
  installVideoTools(which) {
    const list = [].concat(which || []).filter(x => x === 'ytdlp' || x === 'ffmpeg' || x === 'gallerydl');
    if (!list.length) throw Object.assign(new Error('Nothing to install'), { status: 400 });
    if (this._vtInstalling) return { started: false, busy: true };
    this._vtInstalling = true;
    this._videoTools = { ...this.videoToolsInfo(), installing: { tool: '', received: 0, total: 0 }, error: '' };
    let lastEmit = 0;
    this.emit('settings');
    video.install(list, { onProgress: p => { this._videoTools.installing = p; if (Date.now() - lastEmit > 400) { lastEmit = Date.now(); this.emit('settings'); } } })
      .then(async () => { this._vtInstalling = false; this._videoTools = { ...this._videoTools, installing: null, error: '' }; await this.refreshVideoTools(); this.emit('settings'); this._reprobeVideoRequests(); })
      .catch(e => { this._vtInstalling = false; this._videoTools = { ...this._videoTools, installing: null, error: e.message }; this.emit('settings'); });
    return { started: true };
  }

  async updateVideoEngine() {
    const own = path.join(video.toolsDir(), video.exe('yt-dlp'));
    const shipped = path.join(video.bundledDir(), video.exe('yt-dlp'));
    if (!fs.existsSync(own) && fs.existsSync(shipped)) { fs.mkdirSync(path.dirname(own), { recursive: true }); fs.copyFileSync(shipped, own); } // the installed app folder is read-only: update a copy in the user's folder
    if (!fs.existsSync(own)) throw Object.assign(new Error('The video engine was not installed by this app; update it with its own installer (for example: pip install -U yt-dlp)'), { status: 409 });
    if ([...this.downloads.values()].some(d => d.rec.kind === 'video' && d.running)) throw Object.assign(new Error('Wait until the running video downloads are finished'), { status: 409 });
    const output = await video.updateYtDlp([own]);
    this.setSettings({ video: { ...this.settings.video, lastUpdateCheck: Date.now() } });
    await this.refreshVideoTools();
    return { output };
  }

  async _autoUpdateVideoEngine() {
    const s = this.settings.video;
    if (!s.autoUpdate || Date.now() - s.lastUpdateCheck < 3 * 86400000) return;
    try { await this.updateVideoEngine(); } catch { this.setSettings({ video: { ...this.settings.video, lastUpdateCheck: Date.now() } }); }
  }

  /** From the browser extension (the "Download this video" button) or the UI: addresses of a page with a video, plus the browser's cookies for it. */
  videoOpen(o) {
    const urls = [...new Set([].concat(o.urls || [], o.url || []).map(u => String(u).trim()).filter(video.validUrl))].slice(0, 4);
    if (!urls.length) throw Object.assign(new Error('There is no web address to read a video from'), { status: 400 });
    this.videoRequests = this.videoRequests || new Map();
    const same = [...this.videoRequests.values()].find(r => r.urls[0] === urls[0]);
    if (same) return { id: same.id, existing: true };
    const id = crypto.randomUUID();
    const r = {
      id, urls, title: String(o.title || '').slice(0, 200), status: 'probing', error: null, info: null, source: String(o.source || ''), at: Date.now(),
      referer: String(o.referer || urls[0]).slice(0, 2000), userAgent: String(o.userAgent || '').slice(0, 400),
      media: (Array.isArray(o.media) ? o.media : []).filter(m => m && video.validUrl(m.url)).slice(0, 12).map(m => ({ url: m.url, type: String(m.type || '').slice(0, 60), size: +m.size || 0 })),
    };
    const cookies = (Array.isArray(o.cookies) ? o.cookies : []).slice(0, 500);
    if (cookies.length) { r.cookieFile = path.join(this.dataDir, 'cookies', id + '.txt'); video.writeCookieFile(r.cookieFile, cookies); }
    this.videoRequests.set(id, r);
    if (this.videoRequests.size > 20) { const old = this.videoRequests.keys().next().value; this.videoReject(old); }
    this.emit('video-request', id);
    this.emit('settings');
    this._probeVideo(r);
    return { id };
  }

  async _probeVideo(r) {
    const s = this.settings.video;
    const yt = video.resolveTool('yt-dlp', s.ytdlpPath);
    const ff = !!video.resolveTool('ffmpeg', s.ffmpegPath);
    const nativeOk = ff && s.nativeYoutube !== false && r.urls.some(u => youtube.videoId(u)); // YouTube is read through its player API first (no yt-dlp, no login)
    if (!yt && !nativeOk) { r.status = 'needs-tools'; this.emit('settings'); return; }
    r.status = 'probing'; r.error = null; this.emit('settings');
    let err = null;
    for (const u of r.urls) {
      if (nativeOk && youtube.videoId(u)) {
        try { r.info = await youtube.info(u, { ffmpeg: ff }); err = null; break; } catch (e) { err = e; if (['unavailable', 'live', 'geo'].includes(e.code)) break; }
      }
      if (!yt) continue;
      try { r.info = await video.info(u, { cmd: yt, ffmpeg: ff, cookieFile: r.cookieFile, userAgent: r.userAgent, referer: r.referer, cookiesBrowser: (this.settings.video || {}).cookiesBrowser }); err = null; break; } catch (e) { err = e; }
    }
    if (!this.videoRequests || !this.videoRequests.has(r.id)) return;
    if (err) { r.status = 'error'; r.error = { code: err.code || 'failed', message: err.message, hadCookies: !!r.cookieFile }; r.info = null; } else r.status = 'ready';
    this.emit('settings');
  }

  _reprobeVideoRequests() { for (const r of (this.videoRequests ? this.videoRequests.values() : [])) if (r.status === 'needs-tools' || r.status === 'error') this._probeVideo(r); }

  videoView(r) {
    const i = r.info;
    const dir = id => (this.categories.find(c => c.id === id) || this.categories[0]).dir;
    let defaultChoice = '';
    if (i) {
      const cap = this.settings.video.maxHeight;
      const pick = cap ? i.choices.filter(c => c.kind === 'video' && !c.best && c.height <= cap)[0] : null;
      defaultChoice = (pick || i.choices[0]).id;
    }
    const p = i && i.playlist;
    return {
      id: r.id, urls: r.urls, title: i ? i.title : r.title, status: r.status, error: r.error, source: r.source, at: r.at, media: r.media,
      hasFfmpeg: !!video.resolveTool('ffmpeg', this.settings.video.ffmpegPath),
      dirs: { video: dir('video'), audio: dir('music'), list: p ? path.join(dir('video'), videoName(p.title) || 'Playlist') : '' },
      info: i ? { title: i.title, fileName: i ? this._videoBase(r, i.title) : '', extractor: i.extractor, uploader: i.uploader, duration: i.duration, thumbnail: i.thumbnail, moreWithFfmpeg: i.moreWithFfmpeg, defaultChoice,
        choices: i.choices.map(c => ({ id: c.id, label: c.label, detail: c.detail, size: c.size, kind: c.kind, needsFfmpeg: c.needsFfmpeg, best: !!c.best, bitrates: !!c.bitrates })),
        mp3Qualities: video.MP3_QUALITIES, subs: i.subs || [],
        playlist: p ? { title: p.title, count: p.count, next: p.next, loading: !!r.loadingMore, error: r.moreError || '', entries: p.entries.map(e => ({ id: e.id, title: e.title, duration: e.duration, unavailable: e.unavailable })) } : null } : null,
    };
  }

  /** The suggested file name: the video's title, after the page's title when "Start file names with the page title" is on. */
  _videoBase(r, title) {
    const page = this.settings.video.prefixPageTitle ? videoName(r.title).replace(/\s+[-–|]\s+YouTube$/i, '') : '';
    const t = videoName(title);
    return page && t && !page.toLowerCase().includes(t.toLowerCase()) ? page + ' - ' + t : t || page; // no "Title - Title" when the page title is the video title
  }

  /** A file name in `saveDir` that no earlier file uses (yt-dlp skips a file that already exists). */
  _freeVideoBase(saveDir, base, used = new Set()) {
    const taken = b => used.has(b.toLowerCase()) || VIDEO_EXTS.some(e => fs.existsSync(path.join(saveDir, b + '.' + e)));
    const root = base;
    for (let n = 2; taken(base) && n < 500; n++) base = root + ' (' + n + ')';
    used.add(base.toLowerCase());
    return base;
  }

  videoAccept(id, f = {}) {
    const r = this.videoRequests && this.videoRequests.get(id);
    if (!r || !r.info) throw Object.assign(new Error('This video request has expired'), { status: 404 });
    const view = this.videoView(r);
    const c = r.info.choices.find(x => x.id === (f.choiceId || view.info.defaultChoice));
    if (!c) throw Object.assign(new Error('Choose a quality'), { status: 400 });
    const ffmpeg = !!video.resolveTool('ffmpeg', this.settings.video.ffmpegPath);
    if (c.needsFfmpeg && !ffmpeg) throw Object.assign(new Error('FFmpeg is needed for this choice. Install it in Options → Video.'), { status: 409 });
    const later = f.action === 'later';
    const audioQuality = c.audio === 'mp3' && video.MP3_QUALITIES.includes(String(f.audioQuality)) ? String(f.audioQuality) : '0';
    const ext = c.kind === 'audio' ? '.' + ({ mp3: 'mp3', opus: 'opus', flac: 'flac' }[c.audio] || 'm4a') : '.mp4';
    const cat = this.categories.find(x => x.id === (c.kind === 'audio' ? 'music' : 'video')) || this.categories[0];
    const common = { selector: c.selector, audio: c.audio || '', audioQuality, needsFfmpeg: c.needsFfmpeg, label: c.label, userAgent: r.userAgent, referer: r.referer, variant: r.info.variant, withCookies: r.info.withCookies };
    if (r.info.playlist) return this._acceptList(r, c, f, { later, ext, cat, common });
    const saveDir = String(f.saveDir || (c.kind === 'audio' ? view.dirs.audio : view.dirs.video)).trim();
    const base = this._freeVideoBase(saveDir, videoName(f.fileName) || view.info.fileName || 'video');
    // subtitles: only a language the video offers, never text from the page
    const want = f.subs && c.kind === 'video' ? (r.info.subs || []).find(s => s.lang === String(f.subs.lang) && s.auto === !!f.subs.auto) : null;
    const subs = want ? { lang: want.lang, auto: want.auto, embed: !!f.subs.embed && ffmpeg } : null;
    const out = this.add({
      url: r.info.webpageUrl, kind: 'video', fileName: base + ext, saveDir, category: cat.id, description: String(f.description || [c.label, r.info.uploader].filter(Boolean).join(' - ')).slice(0, 300),
      startNow: !later, queue: later ? 'main' : null, rememberPath: !!f.rememberPath, referer: r.referer,
      video: { ...common, pageUrl: r.info.webpageUrl, base, subs, sizeEstimate: c.size || 0, title: r.info.title, cookieFile: r.cookieFile, native: r.info.native ? { id: r.info.id, ...c.native } : undefined },
    });
    this.videoRequests.delete(id);
    this.emit('settings');
    return { ok: true, download: out };
  }

  /** A playlist or channel: every ticked video becomes its own download, numbered in the list's order, in a folder named after the list, through the main queue. */
  _acceptList(r, c, f, { later, ext, cat, common }) {
    const p = r.info.playlist;
    const ids = Array.isArray(f.entries) ? new Set(f.entries.map(String)) : null;
    const picked = p.entries.filter(e => (ids ? ids.has(e.id) : !e.unavailable));
    if (!picked.length) throw Object.assign(new Error('Tick at least one video'), { status: 400 });
    const saveDir = String(f.saveDir || path.join((this.categories.find(x => x.id === cat.id) || cat).dir, videoName(p.title) || 'Playlist')).trim();
    const width = Math.max(2, String(p.entries.length).length), used = new Set();
    let n = 0;
    for (const e of picked) {
      const nr = String(p.entries.indexOf(e) + 1).padStart(width, '0');
      const base = this._freeVideoBase(saveDir, (f.numbered === false ? '' : nr + ' - ') + (videoName(e.title) || 'video'), used);
      let cookieFile; // each download removes its own copy when it finishes
      if (r.cookieFile && fs.existsSync(r.cookieFile)) { cookieFile = r.cookieFile.replace(/\.txt$/, '-' + nr + '.txt'); fs.copyFileSync(r.cookieFile, cookieFile); }
      this.add({
        url: e.url, kind: 'video', fileName: base + ext, saveDir, category: cat.id, description: [p.title, c.label].filter(Boolean).join(' - ').slice(0, 300),
        startNow: false, queue: 'main', referer: r.referer, allowDuplicate: true,
        video: { ...common, pageUrl: e.url, base, subs: null, sizeEstimate: 0, title: e.title, cookieFile },
      });
      n++;
    }
    if (r.cookieFile) fs.rm(r.cookieFile, { force: true }, () => {});
    this.videoRequests.delete(r.id);
    if (!later) this.startQueue('main'); // the queue starts them a few at a time, not all at once
    this.emit('settings');
    return { ok: true, count: n, folder: saveDir };
  }

  /** "Load more": the next videos of a playlist or channel. */
  async videoMore(id) {
    const r = this.videoRequests && this.videoRequests.get(id);
    const p = r && r.info && r.info.playlist;
    if (!p) throw Object.assign(new Error('This video request has expired'), { status: 404 });
    if (!p.next || r.loadingMore) return { ok: true };
    const s = this.settings.video;
    const yt = video.resolveTool('yt-dlp', s.ytdlpPath);
    if (!yt) throw Object.assign(new Error('The video engine (yt-dlp) is not installed'), { status: 409 });
    r.loadingMore = true; r.moreError = ''; this.emit('settings');
    try {
      const more = await video.info(r.info.webpageUrl, { cmd: yt, ffmpeg: !!video.resolveTool('ffmpeg', s.ffmpegPath), cookieFile: r.cookieFile, userAgent: r.userAgent, referer: r.referer, cookiesBrowser: s.cookiesBrowser, start: p.next });
      const have = new Set(p.entries.map(e => e.id));
      const add = more.playlist ? more.playlist.entries.filter(e => !have.has(e.id)) : [];
      p.entries.push(...add.slice(0, Math.max(0, 5000 - p.entries.length)));
      p.next = add.length && more.playlist.next && p.entries.length < 5000 ? more.playlist.next : 0;
    } catch (e) { r.moreError = e.message; } finally { r.loadingMore = false; this.emit('settings'); }
    return { ok: true };
  }

/** "Download a gallery": the pictures of a gallery page, by gallery-dl, into one folder (in the list as one entry). */
  addGallery(o = {}) {
    const url = String(o.url || '').trim();
    if (!/^https?:\/\/\S+$/i.test(url) || url.length > 2048) throw Object.assign(new Error('Enter the address of a gallery page'), { status: 400 });
    let name;
    try { const u = new URL(url); name = (u.hostname.replace(/^www\./, '') + ' ' + decodeURIComponent(u.pathname).replace(/^\/+|\/+$/g, '').replace(/^wiki\//, '').replace(/[_/]+/g, ' ')).trim(); } catch { name = 'gallery'; }
    const folder = pkgLib.safeFolder(o.folderName || name) || 'gallery';
    const images = (this.categories.find(c => c.id === 'images') || this.categories[0]).dir;
    const saveDir = String(o.saveDir || '').trim() || path.join(images, folder);
    const archive = path.join(this.dataDir, 'galleries', crypto.createHash('sha1').update(url).digest('hex').slice(0, 20) + '.sqlite3'); // what was already fetched: a second run gets only new pictures
    const later = o.action === 'later';
    return this.add({ url, kind: 'gallery', fileName: folder, saveDir, category: 'images', description: 'Gallery', startNow: !later, queue: later ? 'main' : null,
      allowDuplicate: true, gallery: { url, archive, range: /^\d+(-\d*)?$/.test(o.range || '') ? o.range : '' } });
  }

  videoReject(id) {
    const r = this.videoRequests && this.videoRequests.get(id);
    if (!r) return false;
    this.videoRequests.delete(id);
    if (r.cookieFile) fs.rm(r.cookieFile, { force: true }, () => {});
    this.emit('settings');
    return true;
  }

  videoRetry(id) {
    const r = this.videoRequests && this.videoRequests.get(id);
    if (!r) throw Object.assign(new Error('This video request has expired'), { status: 404 });
    this._probeVideo(r);
    return true;
  }

  // ---------- "Download File Info": a captured download waits for the user's confirmation ----------
  /** Entry point for downloads the user did not type in (browser takeover, clipboard link, capture proxy). */
  propose(o) {
    if (this._integrationHit(o)) return { ok: true, integrationTest: true };
    if (o.url && links.isWrapped(o.url)) o = { ...o, url: links.unwrap(o.url) };
    if (!this.settings.confirmDownloads || o.confirm === false) return this.add({ ...o, startNow: o.startNow !== false });
    const url = String(o.url || '').trim();
    this.proposals = this.proposals || new Map();
    const same = [...this.proposals.values()].find(p => p.url === url);
    if (same) return { proposal: true, id: same.id };
    const rec = this._newRec({ ...o, queue: null }); // validates the address and derives name, category and folder
    const p = { id: crypto.randomUUID(), url, o: { ...o }, fileName: rec.fileName, category: rec.category, saveDir: rec.saveDir, size: null, contentType: '', status: 'probing', error: '', source: String(o.source || ''), at: Date.now() };
    this.proposals.set(p.id, p);
    if (this.proposals.size > 50) this.proposals.delete(this.proposals.keys().next().value);
    this.emit('proposal', p.id);
    this.emit('settings');
    if (o.post) { p.status = 'ready'; this.emit('settings'); } else this._probeProposal(p); // a form is not submitted twice just to read the file information
    return { proposal: true, id: p.id };
  }

  async _probeProposal(p) {
    try {
      const r = await Promise.race([this.probe({ ...p.o, url: p.url }), new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out reading the file information')), 20000))]);
      if (!this.proposals.has(p.id)) return;
      if (!p.o.fileName) p.fileName = r.fileName || p.fileName;
      if (!p.o.category) p.category = r.category || p.category;
      if (!p.o.saveDir) p.saveDir = r.saveDir || p.saveDir;
      p.size = r.size; p.contentType = r.contentType || '';
    } catch (e) { p.error = e.message; }
    p.status = 'ready';
    this.emit('settings');
  }

  proposalView(p) {
    let exists = false;
    try { exists = fs.existsSync(path.join(p.saveDir, p.fileName)); } catch { /* ignore */ }
    return {
      id: p.id, url: p.url, fileName: p.fileName, category: p.category, saveDir: p.saveDir, size: p.size, contentType: p.contentType, status: p.status, error: p.error,
      source: p.source, at: p.at, exists, inList: [...this.downloads.values()].some(d => d.rec.url === p.url),
    };
  }

  proposalAccept(id, f = {}) {
    const p = this.proposals && this.proposals.get(id);
    if (!p) throw Object.assign(new Error('This download request has expired'), { status: 404 });
    const later = f.action === 'later';
    // a form download was not read first: its name is only a guess from the address, so unless the user typed one, the server's own name is used
    const guessed = p.o.post && !p.o.fileName && (!f.fileName || f.fileName === p.fileName);
    const o = { ...p.o, url: p.url, fileName: guessed ? undefined : f.fileName || p.fileName, category: f.category || p.category, saveDir: f.saveDir || p.saveDir };
    if (f.description !== undefined) o.description = String(f.description);
    if (f.duplicatePolicy && ['number', 'overwrite', 'resume'].includes(f.duplicatePolicy)) o.duplicatePolicy = f.duplicatePolicy; // chosen in the "Duplicate download link" dialog
    const r = this.add({ ...o, startNow: !later, queue: later ? 'main' : null, allowDuplicate: !!f.allowDuplicate, rememberPath: !!f.rememberPath });
    if (r.duplicate && !r.existing && !f.allowDuplicate) return { duplicate: true, existing: r }; // policy "ask": the dialog asks the user
    this.proposals.delete(id);
    this.emit('settings');
    return { ok: true, download: r };
  }

  proposalReject(id) {
    const had = !!(this.proposals && this.proposals.delete(id));
    if (had) this.emit('settings');
    return had;
  }

  previewProposal(id) {
    const p = this.proposals && this.proposals.get(id);
    if (!p) throw Object.assign(new Error('This download request has expired'), { status: 404 });
    return this.previewZip({ ...p.o, url: p.url });
  }

  // ---------- browser-extension pairing: the extension asks, the user allows once, then it receives the API token ----------
  pairRequest(origin, name, browser) {
    if ((this.settings.pairedExtensions || []).some(p => p.origin === origin)) return { approved: true };
    this.pendingPairs = this.pendingPairs || new Map();
    this.deniedPairs = this.deniedPairs || new Map();
    const deniedAt = this.deniedPairs.get(origin);
    if (deniedAt && Date.now() - deniedAt < 10 * 60 * 1000) return { approved: false, denied: true };
    if (!this.pendingPairs.has(origin)) {
      this.pendingPairs.set(origin, { origin, name: String(name || 'Browser extension').slice(0, 60), browser: String(browser || '').slice(0, 20), at: Date.now() });
      this.emit('pair-request', origin);
      this.emit('settings');
    }
    return { approved: false };
  }

  pairDecision(origin, allow) {
    const p = this.pendingPairs && this.pendingPairs.get(origin);
    if (!p) return false;
    this.pendingPairs.delete(origin);
    if (allow) this.setSettings({ pairedExtensions: [...this.settings.pairedExtensions.filter(x => x.origin !== origin), { origin, name: p.name, browser: p.browser, since: Date.now() }] });
    else { (this.deniedPairs = this.deniedPairs || new Map()).set(origin, Date.now()); this.emit('settings'); }
    return true;
  }

  pairRevoke(origin) {
    this.setSettings({ pairedExtensions: this.settings.pairedExtensions.filter(x => x.origin !== origin) });
    return true;
  }

  // ---------- helpers ----------
  /** Saved category lists from older versions get the categories added to the defaults since (e.g. Images).
   *  File types the user already put in another category stay there. */
  _addNewCategories(savedVersion) {
    const defs = defaultCategories();
    for (const add of CATEGORY_ADDITIONS) {
      if (add.version <= savedVersion || this.categories.some(c => c.id === add.id)) continue;
      const cat = defs.find(c => c.id === add.id);
      const taken = new Set(this.categories.flatMap(c => c.exts || []));
      const nc = { ...cat, exts: cat.exts.filter(e => !taken.has(e)) }; // a type the user already put in a category stays there
      const at = this.categories.findIndex(c => c.id === add.after);
      this.categories.splice(at < 0 ? this.categories.length : at + 1, 0, nc);
    }
  }

  categorize(rec) {
    const ext = path.extname(rec.fileName || '').slice(1).toLowerCase();
    let host = '';
    try { host = new URL(rec.url).hostname; } catch { /* ignore */ }
    const byId = this.categories.find(c => c.id === rec.category);
    // categories: file types, optionally restricted to the listed sites only
    const match = this.categories.find(c => c.exts.includes(ext) && (!(c.sites && c.sites.length) || c.sites.some(p => U.globMatch(p, host))));
    const cat = (rec.categoryFixed ? byId : match) || byId || this.categories[0];
    if (!rec.categoryFixed) { rec.category = cat.id; if (!rec.dirFixed) rec.saveDir = cat.dir; }
  }

  /** Should the browser extension hand this download to us? (File Types tab: types, excluded sites, addresses) */
  // ---------- "Test browser integration" ----------
  /** Starts a test: the page at the returned address starts a small download, the extension should hand it to the app. */
  integrationTest(port) {
    const id = crypto.randomBytes(9).toString('hex');
    this._itests = this._itests || new Map();
    this._itests.set(id, { id, at: Date.now(), taken: null, served: false });
    for (const [k, t] of this._itests) if (Date.now() - t.at > 600000) this._itests.delete(k);
    return { id, page: 'http://127.0.0.1:' + port + '/integration-test/' + id };
  }
  integrationResult(id) {
    const t = this._itests && this._itests.get(id);
    if (!t) throw Object.assign(new Error('Unknown test'), { status: 404 });
    return { id, served: t.served, taken: t.taken, waitedMs: Date.now() - t.at };
  }
  integrationServed(id) { const t = this._itests && this._itests.get(id); if (t && !t.taken) t.served = true; return !!t; }
  _integrationHit(o) {
    const m = /^http:\/\/127\.0\.0\.1:\d+\/integration-test\/([0-9a-f]{18})\/adm-integration-test\.zip$/.exec(String((o && o.url) || ''));
    const t = m && this._itests && this._itests.get(m[1]);
    if (!t) return false;
    t.taken = { at: Date.now(), browser: String(o.browser || o.source || 'browser').slice(0, 60), proxy: !!o.browserProxy };
    this.emit('integration', t);
    return true;
  }
  // ---------- the extension's popup ----------
  /** The downloads the popup shows (running first, then the latest), the counts, and the sites never taken over. */
  extensionSummary({ host = '' } = {}) {
    const all = [...this.downloads.values()].filter(d => !d.rec.private).map(d => this.view(d));
    const order = v => (v.status === 'downloading' ? 0 : v.status === 'paused' || v.status === 'queued' ? 1 : v.status === 'error' ? 2 : 3);
    const list = all.sort((a, b) => order(a) - order(b) || (b.completed || b.added || 0) - (a.completed || a.added || 0)).slice(0, 8)
      .map(v => ({ id: v.id, fileName: v.fileName, status: v.status, done: v.done, size: v.size, speed: v.speed, eta: v.eta, error: v.error || '', kind: v.kind }));
    const h = String(host || '').toLowerCase().replace(/^www\./, '');
    return {
      downloads: list,
      active: all.filter(v => v.status === 'downloading').length,
      total: all.length,
      speed: all.reduce((n, v) => n + (v.status === 'downloading' ? v.speed || 0 : 0), 0),
      noTakeoverSites: this.settings.noTakeoverSites || [],
      siteExcluded: !!h && (this.settings.noTakeoverSites || []).some(p => U.globMatch(p, h) || U.globMatch(p, 'www.' + h)),
    };
  }
  /** The popup's "Take over downloads on this site" switch: the host joins or leaves the never-take-over list. */
  extensionSite({ host, takeover }) {
    const h = String(host || '').toLowerCase().replace(/^www\./, '').trim();
    if (!/^[a-z0-9.-]{1,253}$/.test(h)) throw Object.assign(new Error('Not a site name'), { status: 400 });
    const list = (this.settings.noTakeoverSites || []).filter(p => p !== h && p !== '*.' + h);
    if (!takeover) list.push(h, '*.' + h);
    this.setSettings({ noTakeoverSites: list });
    return this.extensionSummary({ host: h });
  }
  /** The extension's options: the whole never-take-over list. */
  extensionSites(list) {
    const clean = [...new Set((Array.isArray(list) ? list : []).map(x => String(x).toLowerCase().trim()).filter(x => /^[*a-z0-9.-]{1,253}$/.test(x)))].slice(0, 500);
    this.setSettings({ noTakeoverSites: clean });
    return { noTakeoverSites: clean };
  }

  /** What the extension's own check found (shown in Options -> Browser). */
  extensionReport(r) {
    const clean = { at: Date.now(), browser: String(r.browser || '').slice(0, 60), version: String(r.version || '').slice(0, 20), checks: (Array.isArray(r.checks) ? r.checks : []).slice(0, 20).map(c => ({ name: String(c.name || '').slice(0, 80), ok: c.ok === true ? true : c.ok === false ? false : null, detail: String(c.detail || '').slice(0, 200) })) };
    this.extensionReports = [clean, ...(this.extensionReports || []).filter(x => x.browser !== clean.browser)].slice(0, 6);
    return { ok: true };
  }

  captureCheck({ url, mime = '', size = 0, extraTypes = [], browserDownload = false }) {
    if (links.isWrapped(url)) url = links.unwrap(url);
    let u;
    try { u = new URL(url); } catch { return { capture: false, reason: 'bad url' }; }
    if (!/^(https?|ftps?|ftpes|sftp|rtmps?|magnet):$/.test(u.protocol)) return { capture: false, reason: 'protocol' };
    if (u.protocol === 'magnet:') return { capture: true, reason: 'magnet link' };
    const s = this.settings;
    if ((s.noTakeoverSites || []).some(p => U.globMatch(p, u.hostname))) return { capture: false, reason: 'site excluded' };
    if ((s.excludeAddresses || []).some(p => U.globMatch(p, u.href) || U.globMatch(p, u.href.replace(/^https?:/, '*:')))) return { capture: false, reason: 'address excluded' };
    const m = mime.split(';')[0].trim().toLowerCase();
    // the address's extension, or (an address like /download.php?id=7 or a form's /getfile) the one its type stands for
    const ext = path.extname(u.pathname).slice(1).toLowerCase() || (U.MIME_EXT[m] || '').slice(1);
    if (ext && [...s.fileTypes, ...extraTypes].includes(ext)) return { capture: true, reason: 'file type' };
    if (m && s.mediaTypes.some(t => t.toLowerCase() === m) && (!size || size > 0)) return { capture: true, reason: 'media type' };
    // the browser already decided this is a file to save (download event, not a page resource): take every type
    if (browserDownload === true && s.captureAllTypes) return { capture: true, reason: 'any file type' };
    return { capture: false, reason: 'type not listed' };
  }

  uniqueName(dir, name, selfId) {
    const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
    const taken = n => {
      const p = path.join(dir, n);
      if (fs.existsSync(p) || fs.existsSync(p + '.sgpart') || fs.existsSync(p + this.settings.partExtension)) return true;
      for (const d of this.downloads.values()) {
        if (d.rec.id !== selfId && d.rec.saveDir === dir && d.rec.fileName === n && d.rec.status !== 'complete') return true;
      }
      return false;
    };
    let n = name, i = 1;
    while (taken(n)) n = `${base}_${++i}${ext}`;
    return n;
  }

  _register(rec) {
    const Cls = rec.kind === 'video' ? VideoDownload : rec.kind === 'gallery' ? GalleryDownload : Download;
    const d = new Cls(rec, {
      settings: () => this.settings, limiter: this.limiter,
      uniqueName: (dir, name, id) => this.uniqueName(dir, name, id),
      categorize: r => this.categorize(r),
      torrentTrackers: () => this._torrentTrackers(),
    });
    d.on('state', () => { this.emit('update', this.view(d)); this.save(); });
    d.on('end', () => this._onEnd(d));
    this.downloads.set(rec.id, d);
    return d;
  }

  _onEnd(d) {
    const r = d.rec;
    if (r.status === 'complete') {
      const q = this.queues.find(x => x.id === r.queue);
      if (q && q.type === 'download') r.queue = null; // finished files are removed from download queues
      r.syncedAt = Date.now();
      this._runCompleteHook(d);
      this.emit('complete', this.view(d));
      this._afterDone(d);
      this._autoExtract(d);
    } else if (r.status === 'error') {
      if (r.queue) {
        r.attempts = (r.attempts || 0) + 1;
        r.retryAt = Date.now() + this.settings.retryIntervalMs;
        r.order = this._maxOrder() + 1; // failed file goes to the end of the queue
      }
    }
    this.emit('update', this.view(d));
    this.saveNow();
  }

  _maxOrder() { let m = 0; for (const d of this.downloads.values()) m = Math.max(m, d.rec.order || 0); return m; }

  _runCompleteHook(d) {
    const cmd = (this.settings.onCompleteCommand || '').trim();
    if (!cmd) return;
    // "Command line parameters" of the virus-check dialog; {file} is replaced, otherwise the path is appended
    const tpl = (this.settings.onCompleteArgs || '').trim();
    const args = tpl ? tpl.split(/\s+/).map(a => a.replace('{file}', d.destPath)) : [];
    if (!tpl || !tpl.includes('{file}')) args.push(d.destPath);
    try { spawn(cmd, args, { detached: true, stdio: 'ignore', shell: false }).on('error', () => {}).unref(); } catch { /* ignore */ }
  }

  /** Per-download "Options on completion" tab (exit / shut down / hang up after this file). */
  _afterDone(d) {
    const a = d.rec.afterDone;
    if (a && (a.exit || a.shutdown || a.hangup || a.sleep)) { this._queueDone({ name: d.rec.fileName, onDone: a }); d.rec.afterDone = null; }
  }

  // ---------- probing / adding ----------
  async probe(opts) {
    const rec = this._newRec({ ...opts });
    if (rec.kind === 'rtmp') {
      const info = rtmpLib.parseUrl(rec.url);
      return { fileName: info.fileBase + '.flv', size: null, resumable: false, category: rec.category, saveDir: rec.saveDir, finalUrl: rec.url, contentType: 'video/x-flv' };
    }
    if (rec.kind === 'torrent') {
      return { fileName: rec.fileName, size: null, resumable: true, category: rec.category, saveDir: rec.saveDir, finalUrl: rec.url, contentType: 'application/x-bittorrent' };
    }
    if (rec.kind === 'dash') {
      return { fileName: rec.fileName.replace(/\.mpd$/i, '') + '.mp4', size: null, resumable: true, category: rec.category, saveDir: rec.saveDir, finalUrl: rec.url, contentType: 'application/dash+xml' };
    }
    if (rec.kind === 'hls') {
      return { fileName: rec.fileName.replace(/\.m3u8$/i, '') + '.ts', size: null, resumable: true, category: rec.category, saveDir: rec.saveDir, finalUrl: rec.url, contentType: 'application/x-mpegURL' };
    }
    const d = new Download(rec, { settings: () => this.settings, limiter: this.limiter, uniqueName: (a, b) => b, categorize: r => this.categorize(r) });
    const p = await d._probe(new AbortController().signal);
    if (p.res) p.res.destroy();
    d._applyProbe(p);
    return { fileName: rec.fileName, size: p.size, resumable: p.resumable, category: rec.category, saveDir: rec.saveDir, finalUrl: p.url, contentType: p.ctype };
  }

  async previewZip(o) {
    const rec = this._newRec(o);
    const d = new Download(rec, { settings: () => this.settings, limiter: this.limiter, uniqueName: (a, b) => b, categorize: () => {} });
    if (d.isFtp || d.isSftp || rec.kind === 'torrent') throw Object.assign(new Error('Preview is available for http(s) links only'), { status: 400 });
    return require('./zip').previewZip(rec.url, { headers: d._headers(), ...d._net() });
  }

  _newRec(o) {
    if (o.url && links.isWrapped(o.url)) o = { ...o, url: links.unwrap(o.url) }; // thunder:// flashget:// qqdl:// -> the address inside
    if (!o.url || !(/^(https?|ftps?|ftpes|sftp|rtmp[a-z]*):\/\//i.test(o.url.trim()) || torrent.isMagnet(o.url) || (/^file:\/\//i.test(o.url.trim()) && torrent.isTorrentUrl(o.url.trim())))) throw Object.assign(new Error('Enter a valid http://, https://, ftp://, ftps://, ftpes://, sftp://, rtmp:// or magnet: address'), { status: 400 });
    const url = o.url.trim();
    const isTorrent = torrent.isMagnet(url) || torrent.isTorrentUrl(url);
    let baseName = U.nameFromUrl(url);
    if (isTorrent) {
      if (torrent.isMagnet(url)) { const mg = torrent.parseMagnet(url); baseName = mg.name || mg.infoHash.toString('hex'); }
      else baseName = baseName.replace(/\.torrent$/i, '');
    }
    const rec = {
      id: crypto.randomUUID(), url, referer: o.referer || '', cookie: o.cookie || '', userAgent: o.userAgent || '',
      ...(o.private === true ? { private: true } : {}), // from a private / incognito window: never written to the saved list
      ...(this._useDebrid(o, url) ? { debrid: true } : {}), // through the debrid account (chosen, or a host in its list)
      username: o.username || '', password: o.password || '',
      ...(cleanPost(o.post) ? { post: cleanPost(o.post) } : {}), // a download that started from a submitted form
      ...(cleanBrowserProxy(o.browserProxy) ? { proxy: cleanBrowserProxy(o.browserProxy) } : {}), // the browser's proxy / VPN (extension option)
      fileName: U.sanitizeName(o.fileName || baseName), nameFixed: !!o.fileName,
      category: o.category || '', categoryFixed: !!o.category, saveDir: o.saveDir || '', dirFixed: !!o.saveDir,
      description: o.description || '', maxConnections: o.maxConnections || 0, overwrite: !!o.overwrite,
      status: 'queued', error: null, size: null, resumable: false, segments: [], bytesDone: 0,
      kind: isTorrent ? 'torrent' : /^rtmp/i.test(url) ? 'rtmp' : o.kind === 'http' ? undefined : o.kind === 'dash' || dash.isDashUrl(url) ? 'dash' : o.kind === 'hls' || hls.isHlsUrl(url) ? 'hls' : undefined,
      etag: null, lastModified: null, queue: o.queue === undefined ? 'main' : o.queue, added: Date.now(), order: 0,
    };
    if (Array.isArray(o.mirrors) && o.mirrors.length) rec.mirrors = o.mirrors.filter(m => /^https?:\/\//i.test(m) && m !== url);
    if (typeof o.checksum === 'string' && o.checksum.trim()) { // typed by the user: must match
      const ck = checksumLib.parseUser(o.checksum);
      if (!ck) throw Object.assign(new Error('The checksum is not an MD5, SHA-1, SHA-256, SHA-384 or SHA-512 value'), { status: 400 });
      rec.checksum = { ...ck, origin: 'user' };
    } else if (o.checksum && o.checksum.type && o.checksum.value) rec.checksum = { type: String(o.checksum.type), value: String(o.checksum.value).toLowerCase(), origin: o.checksum.origin === 'published' ? 'published' : 'metalink' };
    if (isTorrent && o.torrent && typeof o.torrent === 'object') { // chosen in List files: its file list, ticked files, order, layout
      const t = o.torrent;
      rec.torrent = { sequential: !!t.sequential, firstLast: t.firstLast !== false, noFolder: !!t.noFolder };
      if (typeof t.info === 'string' && t.info.length < 64 * 1024 * 1024) { try { const meta = torrent.fromInfo(Buffer.from(t.info, 'base64')); rec.torrent.info = t.info; rec.torrent.hash = meta.infoHash.toString('hex'); if (!o.fileName) rec.fileName = U.sanitizeName(meta.name); if (Array.isArray(t.wanted) && t.wanted.length === meta.files.length && t.wanted.some(Boolean)) rec.torrent.wanted = t.wanted.map(Boolean); } catch { /* read again when it starts */ } }
      if (Array.isArray(t.trackers)) rec.torrent.trackers = t.trackers.filter(torrent.validTracker).slice(0, 200);
    }
    if (o.zip && Array.isArray(o.zip.entries)) { // files picked out of a zip on a server (see listFiles)
      rec.kind = 'zipfiles'; rec.resumable = true; rec.nameFixed = true;
      rec.zip = { entries: o.zip.entries, next: 0, bytes: 0 };
      rec.size = o.zip.entries.reduce((a, e) => a + e.compressed, 0);
    }
    if (o.kind === 'video' && o.video) { rec.kind = 'video'; rec.video = o.video; rec.resumable = true; rec.nameFixed = true; }
    if (o.kind === 'gallery' && o.gallery) { rec.kind = 'gallery'; rec.gallery = { url: o.gallery.url, archive: o.gallery.archive, range: o.gallery.range || '', files: 0, skipped: 0 }; rec.resumable = true; rec.nameFixed = true; }
    if (o.pkg && typeof o.pkg === 'object' && o.pkg.id) rec.pkg = { id: String(o.pkg.id).slice(0, 64), name: String(o.pkg.name || '').slice(0, 200), password: String(o.pkg.password || '').slice(0, 500), extract: !!o.pkg.extract, deleteArchives: !!o.pkg.deleteArchives };
    this.categorize(rec);
    if (!rec.saveDir) rec.saveDir = this.categories[0].dir;
    return rec;
  }

  add(o) {
    if (this._integrationHit(o)) return { ok: true, integrationTest: true };
    if (o.url && links.isWrapped(o.url)) o = { ...o, url: links.unwrap(o.url) };
    // "Duplicate download link": ask | number (numbered name) | overwrite | resume (open/complete existing)
    const dup = o.kind === 'video' ? null : [...this.downloads.values()].find(d => d.rec.url === (o.url || '').trim()); // the same video in another quality is not a duplicate
    const policy = o.allowDuplicate ? 'number' : (o.duplicatePolicy || this.settings.duplicatePolicy);
    if (dup) {
      if (policy === 'ask') return { ...this.view(dup), duplicate: true };
      if (policy === 'resume') {
        if (dup.rec.status !== 'complete' && o.startNow !== false) this.start(dup.rec.id);
        return { ...this.view(dup), duplicate: true, existing: true };
      }
      if (policy === 'overwrite') {
        const old = dup; // remove record + files synchronously enough for a fresh start
        old.stop();
        try { fs.rmSync(old.partPath, { force: true }); if (old.rec.status === 'complete') fs.rmSync(old.destPath, { force: true }); } catch { /* locked: new download will pick a numbered name */ }
        this.downloads.delete(old.rec.id); this.emit('removed', old.rec.id);
      }
    }
    const rec = this._newRec(o);
    if (o.rememberPath && o.saveDir) { const c = this.categories.find(x => x.id === rec.category); if (c) { c.dir = o.saveDir; this.emit('settings', this.settings); } }
    if (o.afterDone) rec.afterDone = o.afterDone;
    rec.order = this._maxOrder() + 1;
    const d = this._register(rec);
    this.emit('update', this.view(d));
    this.saveNow();
    if (o.startNow && !this.settings.addOnly) this.start(rec.id);
    return this.view(d);
  }

  /** A .meta4 / .metalink address: read the file list, add one download per file (with its mirrors and checksum). */
  async addMetalink(o) {
    const probe = new Download(this._newRec({ ...o, url: o.url }), { settings: () => this.settings, limiter: this.limiter, uniqueName: (a, b) => b, categorize: () => {} });
    const buf = await hls.fetchBuf(o.url.trim(), probe._hlsCtx(new AbortController().signal));
    const files = metalink.parse(buf.toString('utf8'));
    if (!files.length) throw Object.assign(new Error('The Metalink file contains no downloadable files'), { status: 400 });
    return files.map(f => {
      const web = f.urls.filter(u => /^https?:/i.test(u));
      const primary = /^https?:/i.test(f.urls[0]) ? web[0] : f.urls[0];
      return this.add({
        ...o, url: primary, mirrors: /^https?:/i.test(primary) ? web.slice(1) : [], checksum: f.hash,
        fileName: f.name.split('/').pop(), allowDuplicate: true,
      });
    });
  }

  /** Download-details panel: per-file Speed Limiter and Options on completion. */
  setDownloadOptions(id, { speedLimit, rememberLimit, afterDone, uploadLimit }) {
    const d = this.get(id);
    if (uploadLimit !== undefined) d.rec.uploadLimit = Math.max(0, Math.min(10 * 1024 * 1024, Math.round(+uploadLimit || 0))); // KB/s, 0 = only the overall limit
    if (speedLimit !== undefined) d.setSpeedLimit(speedLimit);
    if (rememberLimit !== undefined) d.rec.rememberLimit = !!rememberLimit;
    if (afterDone !== undefined) d.rec.afterDone = afterDone;
    this.emit('update', this.view(d)); this.save();
    return this.view(d);
  }

  /** Batch download / Download All Links: items may carry their own file name and description. */
  addItems(items, o = {}) { return items.map(i => this.add({ ...o, ...i })); }

  addMany(urls, o = {}) { return urls.map(url => this.add({ ...o, url })); }

  get(id) { const d = this.downloads.get(id); if (!d) throw Object.assign(new Error('Unknown download'), { status: 404 }); return d; }

  // ---------- control ----------
  start(id) {
    const d = this.get(id);
    if (d.running) return;
    if (d.rec.status === 'complete') return;
    d.rec.retryAt = 0;
    if (this._adapterDown()) return this._waitAdapter(d);
    const go = () => { if (!d.running && d.rec.status !== 'complete') d.start(); };
    if (this.settings.dialup && this.settings.dialup.enabled) {
      let host = '';
      try { host = new URL(d.rec.url).hostname; } catch { /* handled by the engine */ }
      this._online = this._online || this.ensureOnline(host).finally(() => { this._online = null; });
      this._online.then(go, e => { d.rec.status = 'error'; d.rec.error = e.message; this.emit('update', this.view(d)); });
    } else go();
  }

  // ---------- network adapter binding / kill switch ----------
  _adapterDown() { const st = netbind.state(); return st.on && !st.up && st.killSwitch; }

  /** Paused until the chosen adapter is connected again (then started by _adapterTick). */
  _waitAdapter(d) {
    d.rec.adapterWait = true;
    if (d.rec.status !== 'complete') d.rec.status = 'paused';
    d.rec.warning = `Waiting for the network adapter "${this.settings.adapter.name}" (kill switch): it continues when the adapter is connected`;
    this.emit('update', this.view(d)); this.save();
  }

  /** Every 2 s: the adapter went away -> running downloads pause; it came back -> they continue. */
  _adapterTick() {
    const st = netbind.state();
    const down = st.on && !st.up && st.killSwitch;
    const was = this._adapterWasDown || false;
    this._adapterWasDown = down;
    if (down && !was) {
      for (const d of this.downloads.values()) {
        if (d.running) d.stop().catch(() => {}).then(() => this._waitAdapter(d));
        else if (d.rec.status === 'error' && /^Kill switch/.test(d.rec.error || '')) { d.rec.error = null; this._waitAdapter(d); } // failed in the moment before this check
      }
      this.emit('adapter', st);
    } else if (!down) {
      const waiting = [...this.downloads.values()].filter(d => d.rec.adapterWait);
      for (const d of waiting) { d.rec.adapterWait = false; d.rec.warning = ''; this.start(d.rec.id); }
      if (was) this.emit('adapter', st);
    }
  }

  /** Options → Connection: the adapters and the state of the chosen one. */
  adapterStatus() { return { adapters: netbind.adapters(), state: netbind.state() }; }

  async stop(id) { const d = this.get(id); if (d.rec.adapterWait) { d.rec.adapterWait = false; d.rec.warning = ''; } await d.stop(); this.emit('update', this.view(d)); this.saveNow(); }

  async stopAll() { await Promise.all([...this.downloads.values()].map(d => d.stop())); for (const q of [...this.runners.keys()]) this.stopQueue(q); }

  async remove(id, deleteFile = false) {
    const d = this.get(id);
    await d.stop();
    await d.cleanup();
    if (deleteFile && d.rec.kind === 'torrent' && d.rec.torrent && d.rec.torrent.noFolder) await this._removeTorrentFiles(d);
    else if (deleteFile && d.rec.status === 'complete') await fsp.rm(d.destPath, { force: true, recursive: d.rec.kind === 'torrent' || d.rec.kind === 'zipfiles' });
    this.downloads.delete(id);
    this.emit('removed', id);
    this.saveNow();
  }

  async removeCompleted(deleteFiles = false) {
    for (const d of [...this.downloads.values()]) if (d.rec.status === 'complete') await this.remove(d.rec.id, deleteFiles);
  }

  update(id, patch) {
    const d = this.get(id), r = d.rec;
    if (d.running) throw Object.assign(new Error('Stop the download before editing it'), { status: 409 });
    for (const k of ['url', 'referer', 'cookie', 'username', 'password', 'description']) if (patch[k] !== undefined) r[k] = patch[k];
    if (patch.saveDir && patch.saveDir !== r.saveDir) this._moveFiles(d, patch.saveDir, r.fileName);
    if (patch.fileName && patch.fileName !== r.fileName) this._moveFiles(d, r.saveDir, U.sanitizeName(patch.fileName));
    if (patch.category) { r.category = patch.category; r.categoryFixed = true; }
    if (patch.queue !== undefined) r.queue = patch.queue || null;
    this.emit('update', this.view(d)); this.saveNow();
    return this.view(d);
  }

  _moveFiles(d, dir, name) {
    const r = d.rec;
    const from = r.status === 'complete' ? d.destPath : d.partPath;
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, name);
    if (fs.existsSync(from) && (r.status === 'complete' || !this.settings.tempDir)) fs.renameSync(from, r.status === 'complete' ? dest : dest + d.partExt); // a part file in the temp folder keeps its name there
    r.saveDir = dir; r.fileName = name; r.nameFixed = true; r.dirFixed = true;
  }

  /** Re-download a finished/broken file from scratch. */
  async redownload(id) {
    const d = this.get(id);
    await d.stop();
    await d.cleanup({ keepCookies: true });
    Object.assign(d.rec, { segments: [], hls: undefined, dash: undefined, torrent: undefined, bytesDone: 0, status: 'queued', error: null, completed: null, etag: null, lastModified: null, verified: undefined, extract: undefined, repairTried: undefined });
    if (d.rec.zip) Object.assign(d.rec.zip, { next: 0, bytes: 0 });
    this.start(id);
  }

  // ---------- stop and keep, extracting, repairing ----------

  // ---------- torrents and the network: UPnP, local peer discovery, IP blocklist, Windows links ----------

  /** While torrents take connections: the router forwards the port (UPnP), and the local network hears about them (LPD). */
  _torrentNetwork() {
    const lanOff = () => process.env.ADM_TEST_NO_LAN === '1' && !this.settings.torrentLanTest; // tests never talk to the real local network
    const lan = () => this.settings.torrentLanTest || {};
    torrent.setNetworkHooks({
      onListen: port => {
        if (this.settings.torrentUpnp === false || lanOff()) return;
        this.portMapper = this.portMapper || new upnp.PortMapper({ target: lan().upnpTarget, timeoutMs: lan().upnpTarget ? 800 : 3000 });
        // UPnP first; a router without it (Apple AirPort, many others) is asked through NAT-PMP instead
        this.portMapper.start(port).then(st => {
          if (st.state !== 'mapped' && this.settings.torrentUpnp !== false && (!lan().upnpTarget || lan().natpmpGateway)) {
            this.natPmp = this.natPmp || new natpmp.NatPmpMapper({ gateway: lan().natpmpGateway || null, tries: lan().natpmpGateway ? 2 : 4 });
            return this.natPmp.start(port);
          }
        }).then(() => this.emit('settings', this.settings)).catch(() => {});
      },
      onStop: () => {
        if (this.portMapper) this.portMapper.stop().catch(() => {});
        if (this.natPmp) this.natPmp.stop().catch(() => {});
        if (this.lpd) { this.lpd.stop(); this.lpd = null; this._lpdReady = null; }
      },
      onSwarm: (hex, port, priv) => {
        if (priv || this.settings.torrentLpd === false || lanOff()) return; // never for private torrents
        if (!this.lpd) { this.lpd = new Lpd({ onPeer: (h, host, p) => torrent.localPeerFound(h, host, p), listenPort: lan().lpdListenPort, sendTo: lan().lpdSendTo }); this._lpdReady = this.lpd.start(); }
        const l = this.lpd;
        this._lpdReady.then(() => l.add(hex, port), () => { if (this.lpd === l) { this.lpd = null; this._lpdReady = null; } });
      },
      onSwarmEnd: hex => { if (this.lpd) this.lpd.remove(hex); },
    });
  }

  /** The IP blocklist: the saved copy at once, a fresh one when it is 7 days old (or the address changed). */
  _loadBlocklist({ force = false } = {}) {
    const url = this.settings.torrentBlocklist;
    const binFile = path.join(this.dataDir, 'blocklist.bin'), metaFile = path.join(this.dataDir, 'blocklist.json');
    clearInterval(this._blockTimer);
    if (this.rss) this.rss.stop();
    if (!url) { torrent.setBlocklist(null); this._block = { state: 'off' }; return; }
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { /* none yet */ }
    if (meta.url === url && !force) {
      try { const l = blocklistLib.fromBuffer(fs.readFileSync(binFile)); torrent.setBlocklist(h => blocklistLib.blocked(l, h)); this._block = { state: 'ready', ranges: l.starts.length, at: meta.at }; } catch { /* fetched below */ }
    }
    const fetchNow = () => this._fetchBlocklist(url, binFile, metaFile).catch(e => { this._block = { ...(this._block || {}), state: this._block && this._block.ranges ? 'ready' : 'failed', error: e.message }; });
    if (force || meta.url !== url || !(Date.now() - (meta.at || 0) < 7 * 24 * 3600 * 1000) || !this._block || this._block.state !== 'ready') this._blockFetch = fetchNow();
    this._blockTimer = setInterval(() => { if (Date.now() - ((this._block && this._block.at) || 0) > 7 * 24 * 3600 * 1000) fetchNow(); }, 6 * 3600 * 1000);
    this._blockTimer.unref();
  }

  async _fetchBlocklist(url, binFile, metaFile) {
    this._block = { ...(this._block || {}), state: this._block && this._block.ranges ? 'ready' : 'loading' };
    let buf;
    if (/^https?:\/\//i.test(url)) {
      const { res } = await U.open(url, { proxy: this.settings.proxy, timeout: 60000, headers: { 'User-Agent': 'Advance-Download-Manager' } });
      if (res.statusCode >= 400) { res.resume(); throw new Error('HTTP ' + res.statusCode); }
      const parts = []; let n = 0;
      for await (const c of res) { parts.push(c); n += c.length; if (n > 100 * 1024 * 1024) { res.destroy(); throw new Error('the list is too large'); } }
      buf = Buffer.concat(parts);
    } else buf = await fsp.readFile(/^file:/i.test(url) ? require('url').fileURLToPath(url) : url);
    const l = blocklistLib.parse(buf);
    if (!l.starts.length) throw new Error('no address ranges could be read from the list (the last good one stays)');
    fs.writeFileSync(binFile, blocklistLib.toBuffer(l));
    const at = Date.now();
    fs.writeFileSync(metaFile, JSON.stringify({ url, at, ranges: l.starts.length }));
    torrent.setBlocklist(h => blocklistLib.blocked(l, h));
    this._block = { state: 'ready', ranges: l.starts.length, at };
    this.emit('settings', this.settings);
    return this._block;
  }

  /** How Windows starts the app for a link: the desktop window when it runs in it, else this program. */
  _openCommand() {
    if (process.env.ADM_HOST_EXE) return `"${process.env.ADM_HOST_EXE}"`;
    if (require('./paths').isPackaged) return `"${process.execPath}"`;
    return `"${process.execPath}" "${path.join(__dirname, '..', 'bin', 'advance-download-manager.js')}"`;
  }
  _openIcon() { return `"${process.env.ADM_HOST_EXE || process.execPath}",0`; }

  /** Open magnet links and .torrent files with this app (on / off); -> what Windows really does now. */
  torrentLinks(on) {
    if (process.platform !== 'win32') throw Object.assign(new Error('Windows only'), { status: 400 });
    if (on) fileassoc.register(this._openCommand(), this._openIcon()); else fileassoc.unregister();
    if (this.settings.openTorrentLinks !== !!on) { this.settings.openTorrentLinks = !!on; this.saveNow(); }
    return fileassoc.status(this._openCommand());
  }

  /** For Options: the router's port mapping, local peer discovery, the blocklist, the Windows links. */
  torrentNetworkStatus() {
    return {
      upnp: this.settings.torrentUpnp === false ? { state: 'off' } : this.natPmp && this.natPmp.status.state !== 'off' && (!this.portMapper || this.portMapper.status.state !== 'mapped') ? this.natPmp.status : this.portMapper ? { via: 'UPnP', ...this.portMapper.status } : { state: 'idle' },
      lpd: this.settings.torrentLpd === false ? 'off' : this.lpd ? 'on' : 'idle',
      blocklist: this._block || { state: 'off' },
      links: process.platform === 'win32' ? fileassoc.status(this._openCommand()) : { supported: false },
    };
  }

  /** A rule took an RSS article: add its torrent (or link), unless the list already has it. -> 'added' | 'exists' */
  _rssAdd(item, rule) {
    const url = item.torrent || item.link;
    const hashOf = u => { try { return torrent.isMagnet(u) ? torrent.parseMagnet(u).infoHash.toString('hex') : null; } catch { return null; } };
    const h = hashOf(url);
    for (const d of this.downloads.values()) if (d.rec.url === url || (h && (hashOf(d.rec.url) === h || (d.rec.torrent && d.rec.torrent.hash === h)))) return 'exists';
    const v = this.add({ url, saveDir: rule.saveDir || undefined, startNow: !rule.addPaused, queue: rule.addPaused ? 'main' : null, description: item.title, allowDuplicate: true });
    const d = this.downloads.get(v.id);
    if (d) d.rec.warning = `Added by the RSS rule "${rule.name || rule.mustContain}"`;
    return 'added';
  }

  /**
   * A .torrent file chosen in the app (Add Torrent): checked, kept in the data folder (named by its info hash, so the
   * same torrent is kept once) and handed back as a file: link the download reads when it starts.
   */
  saveTorrentFile({ name, data }) {
    const buf = Buffer.from(String(data || ''), 'base64');
    if (!buf.length || buf.length > 10 * 1024 * 1024) throw Object.assign(new Error('That is not a .torrent file'), { status: 400 });
    let meta;
    try { meta = torrent.parseTorrent(buf); } catch (e) { throw Object.assign(new Error(`${String(name || 'The file')} is not a valid .torrent file (${e.message})`), { status: 400 }); }
    const dir = path.join(this.dataDir, 'torrents');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, meta.infoHash.toString('hex') + '.torrent');
    fs.writeFileSync(file, buf);
    return { url: require('url').pathToFileURL(file).href, name: meta.name, files: meta.files.length, size: meta.total };
  }

  // ---------- torrents: details, choices, commands ----------
  torrentInfo(id) { const d = this.get(id); if (d.rec.kind !== 'torrent') throw Object.assign(new Error('Not a torrent'), { status: 409 }); return d.torrentInfo(); }

  /** Ticked files (one flag per file), Download in order, First and last pieces first. */
  async torrentOptions(id, o) {
    const d = this.get(id);
    if (d.rec.kind !== 'torrent') throw Object.assign(new Error('Not a torrent'), { status: 409 });
    await d.setTorrentOptions({ wanted: o.wanted, sequential: o.sequential, firstLast: o.firstLast });
    this.emit('update', this.view(d)); this.saveNow();
    return d.torrentInfo();
  }

  /** reannounce | trackers ({ trackers: text or list }) | recheck */
  async torrentCommand(id, what, o = {}) {
    const d = this.get(id);
    if (d.rec.kind !== 'torrent') throw Object.assign(new Error('Not a torrent'), { status: 409 });
    let r;
    if (what === 'reannounce') r = d.reannounce();
    else if (what === 'trackers') r = await d.addTrackers(Array.isArray(o.trackers) ? o.trackers : String(o.trackers || '').split(/\r?\n/)); // one tracker a line
    else if (what === 'recheck') r = await d.recheckTorrent();
    this.emit('update', this.view(d)); this.saveNow();
    return r;
  }

  /** "Stop and keep": a download that cannot be resumed ends where it is; what arrived is kept as the finished file. */
  async stopKeep(id) {
    const d = this.get(id);
    const ok = await d.stopKeep();
    this.emit('update', this.view(d)); this.saveNow();
    return { ok, view: this.view(d) };
  }

  /** Extract a finished archive into a folder next to it. A zip with damaged entries is repaired once (see repair) when it can be. */
  async extract(id, { auto = false, password = '', force7z = false, keep = false } = {}) {
    const d = this.get(id), r = d.rec;
    if (!password && r.pkg && r.pkg.password) password = r.pkg.password;
    if (!force7z) { const set = this._archiveSetOf(d); force7z = !!(set && set.set.members.length > 1); }
    if (r.status !== 'complete' || !extractLib.kindOf(r.fileName)) throw Object.assign(new Error('Only a finished archive can be extracted'), { status: 409 });
    if (r.extract && r.extract.state === 'running') return this.view(d);
    const set = x => { r.extract = x; this.emit('update', this.view(d)); this.save(); };
    set({ state: 'running', at: Date.now() });
    try {
      const out = await extractLib.extract(d.destPath, { sevenZipPath: this.settings.sevenZipPath, password, force7z });
      set({ state: 'done', dir: out.dir, files: out.files, at: Date.now() });
      if (this.settings.extractDelete && !keep) { const set2 = this._archiveSetOf(d); for (const x of set2 ? set2.members : [d]) await fsp.rm(x.destPath, { force: true }).catch(() => {}); }
    } catch (e) {
      if (e.damaged && r.resumable && !r.repairTried) { // download only the broken entries again, then extract once more
        set({ state: 'repairing', damaged: e.damaged.length, at: Date.now() });
        try { await this.repair(id, { from: e.damaged }); return this.view(d); } catch (e2) { set({ state: 'error', error: e2.message, at: Date.now() }); }
      } else set({ state: 'error', error: e.message, at: Date.now() });
      if (!auto) throw Object.assign(new Error(r.extract.error || e.message), { status: 400 });
    }
    return this.view(d);
  }

  /**
   * Download again only the damaged parts of a finished zip: its entries are tested (sizes and CRC-32), and the file
   * becomes a part file again whose saved positions hold every byte but the broken entries'. Resuming it fetches only
   * those, under the same checks as any resume (a file that changed on the server is never mixed with this one).
   */
  async repair(id, { from = null } = {}) {
    const d = this.get(id), r = d.rec;
    if (r.status !== 'complete' || !/\.zip$/i.test(r.fileName) || r.kind) throw Object.assign(new Error('Only a finished zip download can be repaired'), { status: 409 });
    if (!r.resumable || !(r.size > 0)) throw Object.assign(new Error('The server cannot send parts of this file: download it again instead'), { status: 409 });
    const damaged = from || (await extractLib.zipRun(d.destPath)).damaged;
    if (!damaged.length) return { damaged: 0, bytes: 0 };
    const size = r.size, cuts = damaged.map(x => [Math.max(0, x.from), Math.min(size, x.to)]).filter(x => x[1] > x[0]).sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const c of cuts) { const last = merged[merged.length - 1]; if (last && c[0] <= last[1]) last[1] = Math.max(last[1], c[1]); else merged.push([...c]); }
    const segments = [];
    let at = 0;
    for (const [a, b] of merged) {
      if (a > at) segments.push({ s: at, p: a, e: a }); // good bytes: already there
      segments.push({ s: a, p: a, e: b });              // broken bytes: fetched again
      at = b;
    }
    if (at < size) segments.push({ s: at, p: size, e: size });
    // the finished file becomes the part file again, and the download resumes: only the broken ranges are fetched
    const dest = d.destPath, part = d.partPath;
    await fsp.mkdir(path.dirname(part), { recursive: true });
    try { await fsp.rename(dest, part); } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      await fsp.copyFile(dest, part); await fsp.rm(dest, { force: true }); // temp folder on another drive
    }
    Object.assign(r, { segments, bytesDone: 0, status: 'paused', completed: null, error: null, verified: undefined, repairTried: true, warning: `Downloading again ${damaged.length} damaged file(s) of the archive` });
    this.emit('update', this.view(d)); this.saveNow();
    this.start(id);
    return { damaged: damaged.length, bytes: merged.reduce((a, [x, y]) => a + y - x, 0) };
  }

  /** After a download finishes: extract it when Options say so (a repaired zip is extracted again). */
  _autoExtract(d) {
    const r = d.rec;
    if (r.pkg && r.pkg.extract) { this._packageDone(d).catch(() => {}); return; }
    if (!(this.settings.autoExtract || r.repairTried && r.extract && r.extract.state === 'repairing')) return;
    if (r.kind || r.keptPartial) return;
    const set = this._archiveSetOf(d);
    if (set && set.set.members.length > 1) { // a split archive: only when every volume is here, from its first volume
      if (!set.members.every(x => x.rec.status === 'complete') || set.members.length < set.set.members.length || !set.first) return;
      if (set.first.rec.extract && ['running', 'done'].includes(set.first.rec.extract.state)) return;
      this.extract(set.first.rec.id, { auto: true, force7z: true }).catch(() => {});
      return;
    }
    if (!extractLib.kindOf(r.fileName)) return;
    this.extract(r.id, { auto: true }).catch(() => {});
  }

  // ---------- whole folders, GitHub / Hugging Face packages, files out of a zip on a server ----------

  /**
   * What an address holds, as a list of files to pick from: a GitHub release, a Hugging Face repository (or folder),
   * an FTP folder, a web server's folder listing, or a zip on a server. -> { id, kind, title, files: [{ name, size, hash, fetchable }] }
   */
  async listFiles(o) {
    const url = String(o.url || '').trim();
    const rec = this._newRec({ ...o, url, queue: null });
    const d = new Download(rec, { settings: () => this.settings, limiter: this.limiter, uniqueName: (a, b) => b, categorize: () => {} });
    const net = { headers: d._headers(), ...d._net() };
    const bases = this.settings.hubApi || {};
    let kind, title, files, extra = {};
    if (torrent.isMagnet(url) || torrent.isTorrentUrl(url)) { kind = 'torrent'; const t = await this._listTorrent(url, o); title = t.title; files = t.files; extra = t.extra; }
    else if (hub.parseGithub(url, bases.githubWeb)) { kind = 'github'; ({ title, files } = await hub.listGithub(url, net, bases)); }
    else if (hub.parseHf(url, bases.hfWeb)) { kind = 'huggingface'; ({ title, files } = await hub.listHf(url, net, bases)); }
    else if (ftpLib.isFtpUrl(url) && folderLib.looksLikeFolder(url)) {
      kind = 'folder'; title = folderLib.folderName(url);
      files = await folderLib.listFtp(url, { creds: d._ftpCreds(), timeout: this.settings.timeoutMs, proxy: d._proxy() });
    } else if (/^https?:/i.test(url) && folderLib.looksLikeFolder(url)) { kind = 'folder'; title = folderLib.folderName(url); files = await folderLib.listIndex(url, net); }
    else if (/^https?:/i.test(url)) {
      const z = await require('./zip').previewZip(url, net);
      kind = 'zip'; title = extractLib.baseName(U.nameFromUrl(url));
      files = z.files.filter(f => !f.dir).map(f => ({ name: f.name, size: f.size, compressed: f.compressed, method: f.method, crc: f.crc, offset: f.offset, fetchable: f.fetchable, encrypted: f.encrypted }));
      extra = { zipUrl: url };
    } else throw Object.assign(new Error('Nothing to list at this address: give a folder (ending with /), a zip, a GitHub release or a Hugging Face repository'), { status: 400 });
    if (!files.length) throw Object.assign(new Error('No files were found there'), { status: 404 });
    const id = crypto.randomUUID();
    this.listings = this.listings || new Map();
    this.listings.set(id, { id, kind, title, files, url, o, at: Date.now(), ...extra });
    while (this.listings.size > 20) this.listings.delete(this.listings.keys().next().value);
    return { id, kind, title, count: files.length, files: files.map(f => ({ name: f.name, size: f.size, hash: !!f.hash, fetchable: f.fetchable !== false })), torrent: kind === 'torrent' ? { multi: extra.torrent.multi, private: extra.torrent.private, hash: extra.torrent.hash } : undefined };
  }

  /** A torrent saved straight into Save to: only its own files go (and folders it leaves empty), never Save to itself. */
  async _removeTorrentFiles(d) {
    const meta = d._torrentMeta();
    if (!meta) return;
    const dirs = new Set();
    for (const f of meta.files) {
      const p = path.join(d.rec.saveDir, ...f.path);
      await fsp.rm(p, { force: true }).catch(() => {});
      for (let x = path.dirname(p); x.length > d.rec.saveDir.length && x.startsWith(d.rec.saveDir); x = path.dirname(x)) dirs.add(x);
    }
    for (const x of [...dirs].sort((a, b) => b.length - a.length)) await fsp.rmdir(x).catch(() => {}); // only empty ones
  }

  /** The trackers every public torrent also asks: the user's own (Options), then the public list when it is on. */
  _torrentTrackers() {
    const own = String(this.settings.torrentOwnTrackers || '').split(/\s+/).filter(torrent.validTracker);
    const pub = this.settings.torrentPublicTrackers ? this._publicTrackers() : [];
    return [...new Set([...own, ...pub])].filter(t => this.settings.torrentAllowLocal || !torrent.isLocalAddress(new URL(t).hostname));
  }

  /** The public tracker list, as last fetched (fetched again in the background once a day; an hour later after a failure). */
  _publicTrackers() {
    const f = path.join(this.dataDir, 'public_trackers.json');
    if (!this._pubTrackers) { try { this._pubTrackers = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { this._pubTrackers = { at: 0, tried: 0, list: [] }; } }
    const p = this._pubTrackers, now = Date.now();
    if (!this._pubFetching && now - p.at > 24 * 3600 * 1000 && now - (p.tried || 0) > 3600 * 1000) {
      p.tried = now;
      const url = this.settings.torrentPublicTrackersUrl || 'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt';
      this._pubFetching = (async () => {
        const { res } = await U.open(url, { proxy: this.settings.proxy, timeout: 20000, headers: { 'User-Agent': 'Advance-Download-Manager' } });
        if (res.statusCode >= 400) { res.resume(); throw new Error('HTTP ' + res.statusCode); }
        const parts = []; let n = 0;
        for await (const c of res) { parts.push(c); n += c.length; if (n > 1024 * 1024) { res.destroy(); break; } }
        const list = Buffer.concat(parts).toString('utf8').split(/\s+/).filter(torrent.validTracker).slice(0, 500);
        if (list.length) { this._pubTrackers = { at: Date.now(), tried: Date.now(), list }; fs.writeFileSync(f, JSON.stringify(this._pubTrackers)); }
      })().catch(() => {}).finally(() => { this._pubFetching = null; });
    }
    return p.list || [];
  }

  /** A .torrent (web address or file: link) or a magnet link: its file list (a magnet link asks peers for it, up to a minute). */
  async _listTorrent(url, o) {
    const rec = this._newRec({ ...o, url, queue: null });
    const d = new Download(rec, { settings: () => this.settings, limiter: this.limiter, uniqueName: (a, b) => b, categorize: () => {}, torrentTrackers: () => this._torrentTrackers() });
    let meta, trackers;
    if (torrent.isMagnet(url)) {
      const m = torrent.parseMagnet(url);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), +o.timeoutMs || 60000);
      try {
        meta = await new torrent.Swarm({ infoHash: m.infoHash, trackers: [...m.trackers, ...this._torrentTrackers()], signal: ctl.signal, maxPeers: 30, allowLocal: this.settings.torrentAllowLocal || torrent.localAllowed(), ...require('./download').torrentNet(this.settings, d._dht()) }).fetchMetadata();
      } catch (e) {
        throw Object.assign(new Error(ctl.signal.aborted ? 'No peer sent the file list within a minute: the link may have no trackers while the DHT is off, or a firewall, VPN or network blocks BitTorrent' : e.message), { status: 504 });
      } finally { clearTimeout(timer); }
      trackers = m.trackers;
    } else {
      const buf = await d._torrentFile(new AbortController().signal);
      if (buf.length > 10 * 1024 * 1024) throw Object.assign(new Error('That is not a .torrent file (over 10 MB)'), { status: 400 });
      meta = torrent.parseTorrent(buf);
      trackers = meta.trackers;
    }
    const files = meta.files.map(f => ({ name: f.path.join('/'), size: f.length }));
    return { title: U.sanitizeName(meta.name), files, extra: { torrent: { info: meta.infoBuf.toString('base64'), trackers, multi: meta.multi, private: !!meta.private, hash: meta.infoHash.toString('hex') } } };
  }

  /** Add the picked files of a listing. Folders keep their tree under <save folder>/<listing title>/. */
  addListed({ id, indexes, saveDir, queue, startNow, category, sequential, firstLast, noFolder }) {
    const l = this.listings && this.listings.get(id);
    if (!l) throw Object.assign(new Error('That list is no longer available: list the files again'), { status: 404 });
    const pick = (Array.isArray(indexes) ? indexes : l.files.map((f, i) => i)).map(i => l.files[i]).filter(f => f && f.fetchable !== false);
    if (!pick.length) throw Object.assign(new Error('Pick at least one file'), { status: 400 });
    const root = path.join(saveDir || (this.categories.find(c => c.id === category) || this.categories[0]).dir, U.sanitizeName(l.title));
    const base = { username: l.o.username, password: l.o.password, referer: l.o.referer, cookie: l.o.cookie, queue: queue === undefined ? 'main' : queue, startNow: !!startNow, allowDuplicate: true };
    if (l.kind === 'torrent') { // one download: the torrent with the ticked files
      const picked = new Set(pick.map(f => l.files.indexOf(f)));
      const t = l.torrent;
      const v = this.add({ ...base, url: l.url, saveDir: saveDir || undefined, category: saveDir ? undefined : category || undefined, torrent: { info: t.info, trackers: t.trackers, wanted: l.files.map((f, i) => picked.has(i)), sequential: !!sequential, firstLast: firstLast !== false, noFolder: !!noFolder && t.multi } });
      return { added: 1, downloads: [v] };
    }
    if (l.kind === 'zip') { // one download: the picked files out of the archive, into its folder
      const v = this.add({ ...base, url: l.zipUrl, saveDir: path.dirname(root), fileName: path.basename(root), zip: { entries: pick.map(f => ({ name: f.name, size: f.size, compressed: f.compressed, method: f.method, crc: f.crc, offset: f.offset })) } });
      return { added: 1, downloads: [v] };
    }
    const out = pick.map(f => {
      const parts = f.name.split('/');
      return this.add({ ...base, url: f.url, saveDir: path.join(root, ...parts.slice(0, -1)), fileName: parts[parts.length - 1], checksum: f.hash ? { ...f.hash, origin: 'published' } : undefined });
    });
    return { added: out.length, downloads: out };
  }

  reorder(id, direction) {
    const list = this._queueItems(this.get(id).rec.queue);
    const i = list.findIndex(x => x.rec.id === id);
    const j = direction === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i].rec.order, list[j].rec.order] = [list[j].rec.order, list[i].rec.order];
    this.emit('update', this.view(list[i])); this.emit('update', this.view(list[j]));
    this.save();
  }

  // ---------- settings / categories / queues ----------
  /** The global speed cap: the Speed Limiter, and a (lower) cap while the user is working in another program. */
  _applyLimiter() {
    const s = this.settings, o = s.otherAppsLimit;
    let rate = s.limiterOn ? s.speedLimit : 0;
    if (o && o.enabled && this.otherAppActive) rate = rate > 0 ? Math.min(rate, o.speedLimit) : o.speedLimit;
    this.limiter.configure({ speedLimit: rate, quota: s.quota });
  }

  /** Called with the name of the program that has the focus. */
  _onForeground(app) {
    const active = isOtherApp(app);
    if (active === !!this.otherAppActive) return;
    this.otherAppActive = active;
    this._applyLimiter();
    this.emit('update-limit', active);
  }

  _syncForeground() {
    const want = this.settings.otherAppsLimit.enabled && process.platform === 'win32' && !process.env.ADM_NO_FOREGROUND;
    if (want && !this._fg) {
      this._fg = new ForegroundWatcher();
      this._fg.on('change', app => this._onForeground(app));
      this._fg.start();
      if (this._fg.child) this._fg.child.unref();
    } else if (!want && this._fg) {
      this._fg.stop(); this._fg = null;
      this.otherAppActive = false;
      this._applyLimiter();
    }
  }

  setSettings(patch) {
    const num = (v, lo, hi, d) => Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d;
    const s = normalizeSettings({ ...this.settings, ...patch });
    s.maxConnections = num(s.maxConnections, 1, 32, 8);
    s.speedLimit = num(s.speedLimit, 0, 1e12, 0);
    s.retryIntervalMs = num(s.retryIntervalMs, 1000, 3600000, 30000);
    s.siteRules = siteRules.clean(s.siteRules);
    const before = this.settings;
    this.settings = s;
    if (before && (before.secretStore === 'file') !== (s.secretStore === 'file')) { // moved between the file and the system store
      const old = this._secrets, oldId = this._secretId;
      if (s.secretStore === 'file') { this._secrets = null; this._secretId = null; if (old && oldId) old.remove(oldId); }
      else { this._secretId = null; this._secrets = this._secretsMode() === 'system' ? new secretsLib.SecretStore({ backend: this._secretBackend }) : null; this._secretsBroken = false; }
    }
    if (before && before.torrentBlocklist !== s.torrentBlocklist) this._loadBlocklist({ force: true });
    torrent.setUtp(s.torrentUtp !== false); // new connections (and the next time torrents start listening)
    torrent.setEncryption(s.torrentEncryption);
    if (before && before.openTorrentLinks !== s.openTorrentLinks && process.platform === 'win32') { try { this.torrentLinks(s.openTorrentLinks); } catch { /* shown in Options */ } }
    netbind.configure(s.adapter);
    if (before && before.adapter && before.adapter.name !== s.adapter.name) { // another adapter: nothing keeps using the old one
      U.dropIdleSockets();
      for (const d of this.downloads.values()) if (d.running) d.stop().catch(() => {}).then(() => this.start(d.rec.id));
    }
    this._adapterTick();
    this._applyLimiter();
    this._syncForeground();
    this._refreshPac();
    this.emit('settings', s); this.saveNow();
    return s;
  }

  setCategories(list) { this.categories = list; this.emit('settings', this.settings); this.saveNow(); }

  saveQueue(q) {
    const i = this.queues.findIndex(x => x.id === q.id);
    if (i >= 0) {
      const old = this.queues[i];
      if (old.id === 'main' || old.id === 'sync') q = { ...q, type: old.type };
      this.queues[i] = { ...old, ...q };
    } else this.queues.push({ ...defaultQueues()[0], ...q, id: q.id || crypto.randomUUID() });
    this.emit('settings', this.settings); this.saveNow();
  }

  deleteQueue(id) {
    if (id === 'main' || id === 'sync') throw Object.assign(new Error('Built-in queues cannot be deleted'), { status: 400 });
    this.stopQueue(id);
    this.queues = this.queues.filter(q => q.id !== id);
    for (const d of this.downloads.values()) if (d.rec.queue === id) d.rec.queue = null;
    this.emit('settings', this.settings); this.saveNow();
  }

  _queueItems(qid) {
    return [...this.downloads.values()].filter(d => d.rec.queue === qid).sort((a, b) => (a.rec.order || 0) - (b.rec.order || 0));
  }

  // ---------- queue runner (scheduler semantics) ----------
  startQueue(qid, { scheduled = false } = {}) {
    const q = this.queues.find(x => x.id === qid);
    if (!q) throw Object.assign(new Error('Unknown queue'), { status: 404 });
    if (this.runners.has(qid)) return;
    const run = { stop: false };
    this.runners.set(qid, run);
    this.emit('queues');
    this._runQueue(q, run).catch(e => console.error('queue error', e)).finally(() => {
      this.runners.delete(qid);
      this.emit('queues');
    });
  }

  stopQueue(qid) {
    const run = this.runners.get(qid);
    if (!run) return;
    run.stop = true;
    for (const d of this._queueItems(qid)) if (d.running) d.stop();
  }

  async _runQueue(q, run) {
    const syncQ = q.type === 'sync';
    const checked = new Set();
    const given = new Set(); // gave up (max retries)
    for (;;) {
      if (run.stop) return;
      const live = this.queues.find(x => x.id === q.id) || q;
      const items = this._queueItems(q.id);
      const now = Date.now();
      const running = items.filter(d => d.running).length;
      let slots = Math.max(1, live.parallel) - running;
      let pending = 0;
      for (const d of items) {
        const r = d.rec;
        if (d.running || given.has(r.id)) { if (d.running) pending++; continue; }
        if (syncQ ? checked.has(r.id) && r.status === 'complete' : r.status === 'complete') continue;
        if (live.maxRetries > 0 && (r.attempts || 0) > live.maxRetries) { given.add(r.id); continue; }
        if (r.fatal && !r.retryAt) { given.add(r.id); continue; }
        pending++;
        if (r.retryAt && r.retryAt > now) continue;
        if (slots <= 0) continue;
        if (syncQ && !checked.has(r.id)) {
          checked.add(r.id);
          if (r.status === 'complete' && !(await this._changedOnServer(d))) continue;
          if (r.status === 'complete') await this._resetForSync(d);
        }
        slots--;
        r.fatal = false;
        d.start();
      }
      if (!pending) break;
      await U.sleep(400).catch(() => {});
    }
    if (run.stop) return;
    q.lastRun = Date.now();
    this._queueDone(q);
  }

  async _changedOnServer(d) {
    if (d.isFtp || d.isSftp || ['hls', 'dash', 'rtmp', 'torrent'].includes(d.rec.kind)) return false;
    try {
      const { res } = await U.open(d.rec.url, { headers: { ...d._headers(), Range: 'bytes=0-0' }, ...d._net({ timeout: 15000 }) });
      res.destroy();
      const size = /\/(\d+)\s*$/.exec(res.headers['content-range'] || '')?.[1] ?? res.headers['content-length'];
      const r = d.rec;
      return (r.etag && res.headers.etag && r.etag !== res.headers.etag) ||
        (r.lastModified && res.headers['last-modified'] && r.lastModified !== res.headers['last-modified']) ||
        (size != null && r.size != null && +size !== r.size);
    } catch { return false; }
  }

  async _resetForSync(d) {
    Object.assign(d.rec, { segments: [], bytesDone: 0, status: 'queued', etag: null, lastModified: null, nameFixed: true });
    await fsp.rm(d.destPath, { force: true });
  }

  _queueDone(q) {
    const a = q.onDone || {};
    this.emit('queue-done', q);
    if (a.command) { try { spawn(a.command, [], { detached: true, stdio: 'ignore', shell: true }).on('error', () => {}).unref(); } catch { /* ignore */ } }
    if (a.hangup && os.platform() === 'win32') { try { spawn('rasdial', ['/disconnect'], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch { /* ignore */ } }
    if (a.sleep && !a.shutdown) { // sleep (never hibernate) after a minute that can be cancelled
      this.emit('shutdown-pending', { seconds: 60, name: q.name, action: 'sleep' });
      clearTimeout(this._sleepTimer);
      this._sleepTimer = setTimeout(() => { this._sleepTimer = null; power.sleepNow(); }, 60000);
    }
    if (a.shutdown) {
      this.emit('shutdown-pending', { seconds: 60, name: q.name, action: 'shutdown' });
      const args = os.platform() === 'win32' ? ['/s', '/t', '60', ...(a.force ? ['/f'] : [])] : ['-h', '+1'];
      try { spawn('shutdown', args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch { /* ignore */ }
    }
    if (a.exit) setTimeout(async () => { await this.shutdown(); process.exit(0); }, 10000); // wait 10 s before actions
  }

  _scheduleTick() {
    const now = new Date();
    const hhmm = n => String(n).padStart(2, '0');
    const cur = `${hhmm(now.getHours())}:${hhmm(now.getMinutes())}`;
    for (const q of this.queues) {
      if (!q.scheduled) continue;
      if (q.stopAt && q.stopAt === cur && this.runners.has(q.id)) { this.stopQueue(q.id); continue; }
      if (!q.days.includes(now.getDay())) continue;
      const key = `${now.toDateString()} ${cur}`;
      if (q.startAt && q.startAt === cur && this._lastScheduleKey.get(q.id) !== key) {
        this._lastScheduleKey.set(q.id, key);
        this.startQueue(q.id, { scheduled: true });
        continue;
      }
      // periodic synchronization: re-run every N minutes until the stop time (or end of day)
      if (q.type === 'sync' && q.periodMinutes > 0 && !this.runners.has(q.id) && q.startAt) {
        const [h, m] = q.startAt.split(':').map(Number);
        const startedToday = now.getHours() * 60 + now.getMinutes() >= h * 60 + m;
        const beforeStop = !q.stopAt || cur < q.stopAt;
        if (startedToday && beforeStop && Date.now() - (q.lastRun || 0) >= q.periodMinutes * 60000) this.startQueue(q.id, { scheduled: true });
      }
    }
    // scheduled Site Grabber projects (one-time or periodic synchronization)
    for (const p of this.projects) {
      const sc = p.schedule;
      if (!sc || !sc.enabled) continue;
      if (sc.stopAt && sc.stopAt === cur && p.running && p.job) { const j = this.grabJobs && this.grabJobs.get(p.job); if (j) j.ac.abort(); continue; }
      if (p.running || (sc.days && !sc.days.includes(now.getDay()))) continue;
      const key = `${now.toDateString()} ${cur}`;
      if (sc.startAt === cur && p._key !== key) { p._key = key; this.runProject(p.id).catch(() => {}); continue; }
      if (sc.type === 'periodic' && sc.everyMinutes > 0 && sc.startAt) {
        const [h, m] = sc.startAt.split(':').map(Number);
        const started = now.getHours() * 60 + now.getMinutes() >= h * 60 + m;
        if (started && (!sc.stopAt || cur < sc.stopAt) && Date.now() - (p.lastRun || 0) >= sc.everyMinutes * 60000) this.runProject(p.id).catch(() => {});
      }
    }
  }

  /** "Shut down" dialog: the countdown can be cancelled or skipped. */
  cancelShutdown() { if (this._sleepTimer) { clearTimeout(this._sleepTimer); this._sleepTimer = null; return; } try { require('child_process').spawn('shutdown', process.platform === 'win32' ? ['/a'] : ['-c'], { stdio: 'ignore' }).on('error', () => {}); } catch { /* ignore */ } }
  shutdownNow() { if (this._sleepTimer) { clearTimeout(this._sleepTimer); this._sleepTimer = null; power.sleepNow(); return; } try { require('child_process').spawn('shutdown', process.platform === 'win32' ? ['/s', '/t', '0', '/f'] : ['-h', 'now'], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch { /* ignore */ } }

  // ---------- proxy auto-configuration (PAC) ----------
  _refreshPac() {
    const pac = require('./pac');
    pac.loadPac(this.settings.proxy).then(() => { this.pacError = null; }, e => { this.pacError = e.message; this.emit('pac-error', e.message); });
  }

  /** "Test" button of the Proxy dialog: what would this script return for a URL? */
  async testPac({ pacUrl, url }) {
    const { Pac, loadPac } = require('./pac');
    await loadPac({ mode: 'pac', pacUrl });
    const u = new URL(url);
    await require('./pac').prepare(u.hostname);
    const r = require('./pac').active().find(url, u.hostname);
    return { result: r === undefined ? 'script error (connections go direct)' : r === null ? 'DIRECT' : `${r.type === 'socks' ? 'SOCKS' + r.version : 'PROXY'} ${r.host}:${r.port}`, class: Pac.name };
  }

  // ---------- Dial Up / VPN (Windows RAS) ----------
  rasEntries() {
    if (process.platform !== 'win32') return [];
    const names = new Set();
    for (const f of [path.join(process.env.APPDATA || '', 'Microsoft/Network/Connections/Pbk/rasphone.pbk'), path.join(process.env.ProgramData || 'C:/ProgramData', 'Microsoft/Network/Connections/Pbk/rasphone.pbk')]) {
      try { for (const m of fs.readFileSync(f, 'latin1').matchAll(/^\[(.+)\]\s*$/gm)) names.add(m[1]); } catch { /* no phone book */ }
    }
    return [...names];
  }

  _rasdial(args) {
    return new Promise((resolve, reject) => require('child_process').execFile('rasdial', args, { windowsHide: true, timeout: 120000 }, (e, out) => (e ? reject(Object.assign(e, { out })) : resolve(out))));
  }

  /** Connect the configured entry, redialling (attempts, seconds between). */
  async dialUp() {
    const d = this.settings.dialup;
    if (!d || !d.entry) throw new Error('No Dial Up / VPN connection selected in Options');
    const attempts = Math.max(1, Math.min(20, d.redialAttempts || 3));
    let last;
    for (let i = 1; i <= attempts; i++) {
      this.emit('dial', { attempt: i, of: attempts });
      try { await this._rasdial([d.entry, ...(d.user ? [d.user, d.pass || ''] : [])]); return true; } catch (e) { last = e; }
      if (i < attempts) await U.sleep(Math.max(1, d.redialSeconds || 10) * 1000);
    }
    const raw = String(last && (last.out || last.message));
    const why = /623/.test(raw) ? 'no Dial Up / VPN connection with this name exists in Windows' : raw.trim().split(String.fromCharCode(10)).pop().trim();
    throw new Error('Could not connect ' + d.entry + ': ' + why);
  }

  async ensureOnline(host) {
    if (host) { try { await require('dns').promises.lookup(host); return true; } catch { /* offline: dial */ } }
    return this.dialUp();
  }

  // ---------- Site Grabber jobs and scheduled projects ----------
  startGrab(opts) {
    const { explore } = require('./grabber');
    if (!/^https?:\/\//i.test(opts.startUrl || '')) throw Object.assign(new Error('Enter a valid start URL'), { status: 400 });
    if (opts.savePages) opts.saveRoot = opts.saveDir || path.join(DL_ROOT, 'Sites');
    const job = { id: crypto.randomUUID(), files: [], pages: [], stats: { pages: 0, files: 0, errors: 0, filtered: 0 }, running: true, ac: new AbortController(), opts };
    this.grabJobs = this.grabJobs || new Map();
    this.grabJobs.set(job.id, job);
    job.done = explore(opts, {
      signal: job.ac.signal, proxy: this.settings.proxy,
      onFile: f => job.files.push(f),
      onPage: (u, s, local) => {
        if (local) job.pages.push({ url: u, local });
        job.stats = { ...s };
        this.emit('grabber', { id: job.id, running: true, stats: job.stats, count: job.files.length });
      },
    }).then(s => { job.stats = { ...s }; }, e => { job.error = e.message; }).finally(() => {
      job.running = false;
      this.emit('grabber', { id: job.id, running: false, stats: job.stats, count: job.files.length, error: job.error });
    });
    return job;
  }

  grabJob(id) {
    const j = this.grabJobs && this.grabJobs.get(id);
    if (!j) throw Object.assign(new Error('Unknown grabber job'), { status: 404 });
    return j;
  }

  grabAdd(job, indexes, queue = 'main') {
    const { convertLinks } = require('./grabber');
    const chosen = (indexes || job.files.map((_, i) => i)).map(i => job.files[i]).filter(Boolean);
    const added = chosen.map(f => this.add({
      url: f.url, referer: f.referer, queue, allowDuplicate: true, overwrite: !!job.opts.overwrite,
      ...(f.local ? { saveDir: path.dirname(f.local), fileName: path.basename(f.local) } : {}),
    }));
    const converted = job.opts.savePages ? convertLinks(job.pages, chosen) : 0;
    return { added: added.length, pagesConverted: converted };
  }

  saveProject(p) {
    const i = this.projects.findIndex(x => x.id === p.id);
    const proj = { id: p.id || crypto.randomUUID(), name: p.name || p.opts.startUrl, opts: p.opts, checked: p.checked || [],
      schedule: p.schedule || { enabled: false }, lastRun: 0 };
    if (i >= 0) this.projects[i] = { ...this.projects[i], ...proj, lastRun: this.projects[i].lastRun }; else this.projects.push(proj);
    this.saveNow(); this.emit('settings', this.settings);
    return proj;
  }

  deleteProject(id) { this.projects = this.projects.filter(p => p.id !== id); this.saveNow(); this.emit('settings', this.settings); }

  /** Run a saved grabber project the way the scheduler does: explore only / explore + download / download checked. */
  async runProject(id) {
    const p = this.projects.find(x => x.id === id);
    if (!p || p.running) return;
    p.running = true; p.lastRun = Date.now();
    try {
      const action = (p.schedule && p.schedule.action) || 'explore-download';
      if (action === 'download-checked') {
        this.addItems((p.checked || []).map(url => ({ url })), { queue: 'main', allowDuplicate: p.schedule.type === 'periodic' ? false : true, duplicatePolicy: 'resume' });
      } else {
        const job = this.startGrab({ ...p.opts });
        p.job = job.id;
        await job.done;
        p.lastCount = job.files.length;
        if (action === 'explore-download') this.grabAdd(job, null, 'main');
      }
      if (p.schedule && p.schedule.onDone) this._queueDone({ name: p.name, onDone: p.schedule.onDone });
    } finally { p.running = false; delete p.job; this.saveNow(); this.emit('settings', this.settings); }
  }

  // ---------- "Download All Links" collections (sent by the browser extension) ----------
  collect({ links, referer = '', title = '', kind = '', silent = false, password = '' }) {
    const seen = new Set(), items = [];
    for (const l of links || []) {
      try {
        const u = new URL(l.url);
        if (!/^(https?|ftp):$/.test(u.protocol) || seen.has(u.href)) continue;
        seen.add(u.href);
        items.push({ url: u.href, text: String(l.text || '').trim().slice(0, 200), name: decodeURIComponent(path.basename(u.pathname) || u.hostname), state: 'checking' });
      } catch { /* skip */ }
    }
    this.collections = this.collections || new Map();
    const id = crypto.randomUUID();
    const packages = pkgLib.group(items, { referer, title });
    const c = { id, referer, title, items, packages, kind: kind === 'images' ? 'images' : 'links', password: String(password || '').slice(0, 500), checking: items.length > 0, at: Date.now() };
    this.collections.set(id, c);
    this._checkLinks(c);
    if (silent) return { id, count: items.length };
    for (const [k, v] of this.collections) if (Date.now() - v.at > 3600000) this.collections.delete(k);
    this.emit('collect', { id, count: items.length });
    return { id, count: items.length };
  }

  collection(id) {
    const c = this.collections && this.collections.get(id);
    if (!c) throw Object.assign(new Error('Unknown collection'), { status: 404 });
    return c;
  }

  // ---------- Click'n'Load (link sites send their links to 127.0.0.1:9666) ----------
  /** Keeps the computer awake while downloads run (Options > General). Started once by the app. */
  startKeepAwake({ keeper = new power.KeepAwake() } = {}) {
    if (this._awake) return this._awake;
    this._awake = keeper;
    const tick = () => this._awake && this._awake.set(this.settings.keepAwake !== false && [...this.downloads.values()].some(d => d.running && d.rec.status === 'downloading'));
    this._awakeTimer = setInterval(tick, 3000); this._awakeTimer.unref();
    tick();
    return keeper;
  }

  async startClickNLoad({ port } = {}) {
    if (this.settings.clickNLoad === false || this._cnl) return this._cnl || null;
    this._cnl = await cnlLib.start(x => this._cnlLinks(x), { port });
    if (!this._cnl.port) this._cnl = null; // the port is taken (JDownloader running?): not an error, the other program gets the links
    return this._cnl;
  }

  _cnlLinks({ site, links, passwords, source, package: pkgName }) {
    const rule = (this.settings.clickNLoadSites || []).find(s => s.host === site);
    if (rule && rule.allow === false) return; // blocked once and for all
    const c = this.collect({ links: links.map(url => ({ url })), referer: /^https?:\/\//.test(source) ? source : site ? 'https://' + site + '/' : '', title: pkgName || (site ? "Click'n'Load from " + site : "Click'n'Load"), silent: true, password: passwords });
    const col = this.collections.get(c.id);
    col.site = site; col.cnl = true;
    if (rule && rule.allow) this.emit('collect', { id: c.id, count: c.count });
    else { col.asking = true; this.emit('cnl-ask', { id: c.id, site, count: c.count }); } // the first time a site sends links: ask
  }

  /** The answer to "Allow <site> to send links?": once, always, or never. */
  clickNLoadAnswer(id, { allow = false, remember = false } = {}) {
    const c = this.collection(id);
    if (!c.cnl) throw Object.assign(new Error('Not a Click\'n\'Load request'), { status: 400 });
    if (remember && c.site) this.setSettings({ clickNLoadSites: [...(this.settings.clickNLoadSites || []).filter(s => s.host !== c.site), { host: c.site, allow: !!allow }].slice(-200) });
    c.asking = false;
    if (!allow) { this.collections.delete(id); return { ok: true, shown: false }; }
    this.emit('collect', { id, count: c.items.length });
    return { ok: true, shown: true };
  }

  /** Should a new download go through the debrid account? The user's choice, or else a host in the account's list. */
  _useDebrid(o, url) {
    const d = this.settings.debrid || {};
    if (!d.service || !/^https?:/i.test(url || '')) return false;
    if (o.debrid === true || o.debrid === false) return o.debrid;
    return d.auto !== false && debrid.matches(d.hosts, url);
  }

  /** Options > Site Logins > Check account. */
  async debridCheck(cfg) { return debrid.check({ ...(this.settings.debrid || {}), ...(cfg || {}) }); }

  /** Is each link of a collection online? A few at a time; offline ones (404, 410) are unticked in the dialog. */
  async _checkLinks(c) {
    if (this.settings.linkCheck === false) { for (const i of c.items) i.state = 'unknown'; c.checking = false; return; }
    const headers = { 'User-Agent': this.settings.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Advance Download Manager/1.0', Accept: '*/*', ...(c.referer ? { Referer: c.referer } : {}) };
    await pkgLib.pool(c.items, 6, async it => {
      const r = await pkgLib.check(it.url, { headers, timeout: 10000, net: { proxy: this.settings.proxy } });
      Object.assign(it, { state: r.state, size: r.size == null ? null : r.size, reason: r.reason || '' });
      if (r.name) it.name = r.name;
    });
    c.checking = false;
  }

  /** "Download all links" -> the ticked links, each in its package's folder, with the package's archive settings. */
  collectAdd(id, b = {}) {
    const c = this.collection(id);
    const byKey = new Map(c.packages.map(p => [p.key, p]));
    const opts = new Map((Array.isArray(b.packages) ? b.packages : []).map(p => [String(p.key), p]));
    const added = [];
    for (const i of (b.items || [])) {
      const it = c.items.find(x => x.url === i.url);
      if (!it) continue; // only links of this collection
      const p = byKey.get(it.pkg), o = opts.get(it.pkg) || {};
      const folder = pkgLib.safeFolder(o.folder !== undefined ? o.folder : (p && p.folder) || '');
      const base = b.saveDir ? String(b.saveDir) : b.category ? (this.categories.find(x => x.id === b.category) || this.categories[0]).dir : '';
      const pkgRec = p && (o.extract || o.password || o.deleteArchives) ? { id: c.id + ':' + p.key, name: p.name, password: o.password || '', extract: !!o.extract, deleteArchives: !!o.deleteArchives } : undefined;
      const one = { url: it.url, fileName: i.fileName, description: i.description, referer: c.referer, pkg: pkgRec };
      if (folder) { // the package's own folder: under the chosen one, or under the file's category folder
        const rec = this._newRec({ ...one, queue: null });
        one.saveDir = path.join(base || rec.saveDir, folder);
      } else if (b.saveDir) one.saveDir = b.saveDir;
      if (b.category) one.category = b.category;
      added.push(this.add({ ...one, queue: b.queue === undefined ? 'main' : b.queue, startNow: !!b.startNow, duplicatePolicy: 'number' }));
    }
    return { added: added.length };
  }

  /** The other volumes of a split archive that this download belongs to, among the downloads in the same folder -> { set, members, first } or null. */
  _archiveSetOf(d) {
    const r = d.rec;
    const here = [...this.downloads.values()].filter(x => x.rec.saveDir === r.saveDir && !x.rec.kind);
    const sets = pkgLib.archiveSets(here.map(x => x.rec.fileName));
    const s = sets.find(x => x.members.includes(r.fileName));
    if (!s) return null;
    const members = here.filter(x => s.members.includes(x.rec.fileName));
    return { set: s, members, first: members.find(x => x.rec.fileName === s.first) || null };
  }

  /** A finished download of a package: when the package is complete, its archives are extracted (with its password), and deleted if asked. */
  async _packageDone(d) {
    const pkg = d.rec.pkg;
    if (!pkg || !pkg.extract) return false;
    const members = [...this.downloads.values()].filter(x => x.rec.pkg && x.rec.pkg.id === pkg.id);
    if (!members.every(x => x.rec.status === 'complete')) return true; // the others are still coming
    const names = members.map(x => x.rec.fileName);
    const sets = pkgLib.archiveSets(names);
    const inSets = new Set(sets.flatMap(s => s.members));
    const jobs = [...sets.map(s => ({ first: members.find(x => x.rec.fileName === s.first), all: members.filter(x => s.members.includes(x.rec.fileName)), split: true })),
      ...members.filter(x => !inSets.has(x.rec.fileName) && extractLib.kindOf(x.rec.fileName)).map(x => ({ first: x, all: [x], split: false }))];
    for (const j of jobs) {
      if (!j.first || (j.first.rec.extract && ['running', 'done'].includes(j.first.rec.extract.state))) continue;
      try {
        await this.extract(j.first.rec.id, { auto: true, password: pkg.password, force7z: j.split, keep: true });
        if (j.first.rec.extract && j.first.rec.extract.state === 'done' && pkg.deleteArchives) for (const x of j.all) await fsp.rm(x.destPath, { force: true }).catch(() => {});
      } catch { /* the error is on the download */ }
    }
    return true;
  }

  // ---------- Windows startup registration ("Start with Windows") ----------
  autostart(enable) {
    if (process.platform === 'linux' || process.platform === 'darwin') return this._autostartUnix(enable);
    if (process.platform !== 'win32') return false;
    const { spawnSync } = require('child_process');
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    if (enable === undefined) return spawnSync('reg', ['query', key, '/v', 'Advance Download Manager'], { windowsHide: true }).status === 0;
    const { isPackaged } = require('./paths');
    const script = path.join(__dirname, '..', 'bin', 'advance-download-manager.js');
    const host = process.env.ADM_HOST_EXE; // set by the native window host: start that on login, not the bare engine
    const cmd = host ? `"${host}" --minimized` : isPackaged ? `"${process.execPath}" --no-open` : `"${process.execPath}" "${script}" --no-open`;
    const r = enable
      ? spawnSync('reg', ['add', key, '/v', 'Advance Download Manager', '/t', 'REG_SZ', '/d', cmd, '/f'], { windowsHide: true })
      : spawnSync('reg', ['delete', key, '/v', 'Advance Download Manager', '/f'], { windowsHide: true });
    return enable ? r.status === 0 : true;
  }

  /** Start at login on Linux (~/.config/autostart/*.desktop) and macOS (~/Library/LaunchAgents/*.plist), without opening the browser. */
  _autostartUnix(enable, home = os.homedir()) {
    const { isPackaged } = require('./paths');
    const args = isPackaged ? [process.execPath, '--no-open'] : [process.execPath, path.join(__dirname, '..', 'bin', 'advance-download-manager.js'), '--no-open'];
    const mac = process.platform === 'darwin';
    const file = mac ? path.join(home, 'Library', 'LaunchAgents', 'io.github.kaushalsah606.advance-download-manager.plist') : path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'autostart', 'advance-download-manager.desktop');
    if (enable === undefined) return fs.existsSync(file);
    if (!enable) { try { fs.rmSync(file, { force: true }); } catch { /* gone */ } return true; }
    const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const q = s => /[\s"'\\$`]/.test(s) ? '"' + String(s).replace(/(["\\$`])/g, '\\$1') + '"' : s; // quoting for the Exec line of a .desktop file
    const body = mac
      ? `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>io.github.kaushalsah606.advance-download-manager</string>\n  <key>ProgramArguments</key><array>${args.map(x => '<string>' + xml(x) + '</string>').join('')}</array>\n  <key>RunAtLoad</key><true/>\n</dict></plist>\n`
      : `[Desktop Entry]\nType=Application\nName=Advance Download Manager\nExec=${args.map(q).join(' ')}\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return true;
  }

  // ---------- import ----------
  static extractUrls(text) {
    const set = new Set();
    for (const m of String(text).matchAll(/\b(?:https?|ftps?|ftpes|sftp|thunder|flashget|qqdl):\/\/[^\s"'<>]+|\bmagnet:\?[^\s"'<>]+/gi)) set.add(links.unwrap(m[0].replace(/[),.;]+$/, '')));
    return [...set];
  }
}

module.exports = { Manager, DL_ROOT, defaultSettings, normalizeSettings };
