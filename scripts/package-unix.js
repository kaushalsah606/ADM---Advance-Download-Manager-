'use strict';
// Packages build/unix/advance-download-manager (made by build-unix.js) into release/:
//   Linux  advance-download-manager-<v>-linux-<arch>.tar.gz, advance-download-manager_<v>_<arch>.deb,
//          advance-download-manager-<v>-1.<arch>.rpm, Advance_Download_Manager-<v>-<arch>.AppImage
//   macOS  advance-download-manager-<v>-macos-<arch>.tar.gz   (the Homebrew formula is written by homebrew-formula.js)
// Needs: tar; dpkg-deb (deb); rpmbuild (rpm, apt package "rpm"); the AppImage step downloads appimagetool.
// The program is never stripped (dpkg-deb does not strip; the rpm spec turns stripping off): the app lives in a section strip would remove.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const v = pkg.version;
const exe = path.join(root, 'build', 'unix', 'advance-download-manager');
if (!fs.existsSync(exe)) { console.error('Run scripts/build-unix.js first'); process.exit(1); }
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const out = process.env.ADM_RELEASE_DIR ? path.resolve(process.env.ADM_RELEASE_DIR) : path.join(root, 'release');
const work = path.join(root, 'build', 'pkg');
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(out, { recursive: true });
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
const put = (src, dest, mode) => { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(src, dest); if (mode) fs.chmodSync(dest, mode); };
const write = (dest, text, mode) => { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, text); if (mode) fs.chmodSync(dest, mode); };
const ICON = path.join(root, 'assets', 'logo.png');
const SUMMARY = 'Download manager: segmented and resumable HTTP(S), FTP(S), SFTP, BitTorrent, videos';
const DESCRIPTION = 'Advance Download Manager splits downloads into self-tuning segments, resumes after errors and restarts, takes over browser downloads, and handles torrents, videos (yt-dlp), archives and checksums. Its interface opens in your browser.';
const desktop = exec => `[Desktop Entry]\nType=Application\nName=Advance Download Manager\nComment=${SUMMARY}\nExec=${exec}\nIcon=advance-download-manager\nTerminal=false\nCategories=Network;FileTransfer;\nMimeType=x-scheme-handler/magnet;application/x-bittorrent;\nStartupNotify=false\n`;
const made = [];

function tarball(platform) {
  const name = `advance-download-manager-${v}-${platform}-${arch}`;
  const dir = path.join(work, name);
  put(exe, path.join(dir, 'advance-download-manager'), 0o755);
  put(path.join(root, 'LICENSE'), path.join(dir, 'LICENSE'));
  put(path.join(root, 'README.md'), path.join(dir, 'README.md'));
  if (platform === 'linux') { write(path.join(dir, 'advance-download-manager.desktop'), desktop('advance-download-manager')); put(ICON, path.join(dir, 'advance-download-manager.png')); }
  const file = path.join(out, name + '.tar.gz');
  run('tar', ['-czf', file, '-C', work, name]);
  made.push(file);
}

function deb() {
  const a = arch === 'arm64' ? 'arm64' : 'amd64';
  const r = path.join(work, 'deb');
  put(exe, path.join(r, 'opt', 'advance-download-manager', 'advance-download-manager'), 0o755);
  put(path.join(root, 'LICENSE'), path.join(r, 'usr', 'share', 'doc', 'advance-download-manager', 'copyright'));
  write(path.join(r, 'usr', 'share', 'applications', 'advance-download-manager.desktop'), desktop('/usr/bin/advance-download-manager %U'));
  put(ICON, path.join(r, 'usr', 'share', 'pixmaps', 'advance-download-manager.png'));
  fs.mkdirSync(path.join(r, 'usr', 'bin'), { recursive: true });
  fs.symlinkSync('/opt/advance-download-manager/advance-download-manager', path.join(r, 'usr', 'bin', 'advance-download-manager'));
  const size = Math.ceil(fs.statSync(exe).size / 1024) + 1200;
  write(path.join(r, 'DEBIAN', 'control'), `Package: advance-download-manager\nVersion: ${v}\nArchitecture: ${a}\nMaintainer: @kaushalsah606 <noreply@github.com>\nInstalled-Size: ${size}\nSection: net\nPriority: optional\nRecommends: xdg-utils\nHomepage: https://github.com/kaushalsah606/Advance-Download-Manager-ADM-\nDescription: ${SUMMARY}\n ${DESCRIPTION}\n`);
  const file = path.join(out, `advance-download-manager_${v}_${a}.deb`);
  run('dpkg-deb', ['--build', '--root-owner-group', r, file]);
  made.push(file);
}

function rpm() {
  const a = arch === 'arm64' ? 'aarch64' : 'x86_64';
  const top = path.join(work, 'rpm');
  const stage = path.join(top, 'stage');
  put(exe, path.join(stage, 'opt', 'advance-download-manager', 'advance-download-manager'), 0o755);
  write(path.join(stage, 'usr', 'share', 'applications', 'advance-download-manager.desktop'), desktop('/usr/bin/advance-download-manager %U'));
  put(ICON, path.join(stage, 'usr', 'share', 'pixmaps', 'advance-download-manager.png'));
  put(path.join(root, 'LICENSE'), path.join(stage, 'usr', 'share', 'licenses', 'advance-download-manager', 'LICENSE'));
  const spec = path.join(top, 'adm.spec');
  write(spec, `Name: advance-download-manager
Version: ${v}
Release: 1
Summary: ${SUMMARY}
License: MIT
URL: https://github.com/kaushalsah606/Advance-Download-Manager-ADM-
AutoReqProv: no
%global __os_install_post %{nil}
%global debug_package %{nil}
%global _build_id_links none

%description
${DESCRIPTION}

%install
cp -a ${stage}/. %{buildroot}/
mkdir -p %{buildroot}/usr/bin
ln -s /opt/advance-download-manager/advance-download-manager %{buildroot}/usr/bin/advance-download-manager

%files
/opt/advance-download-manager
/usr/bin/advance-download-manager
/usr/share/applications/advance-download-manager.desktop
/usr/share/pixmaps/advance-download-manager.png
%license /usr/share/licenses/advance-download-manager/LICENSE
`);
  run('rpmbuild', ['-bb', '--target', a, '--define', '_topdir ' + top, spec]);
  const built = path.join(top, 'RPMS', a, `advance-download-manager-${v}-1.${a}.rpm`);
  const file = path.join(out, path.basename(built));
  fs.copyFileSync(built, file);
  made.push(file);
}

async function appimage() {
  const a = arch === 'arm64' ? 'aarch64' : 'x86_64';
  const app = path.join(work, 'AppDir');
  put(exe, path.join(app, 'usr', 'bin', 'advance-download-manager'), 0o755);
  write(path.join(app, 'AppRun'), '#!/bin/sh\nexec "$(dirname "$(readlink -f "$0")")/usr/bin/advance-download-manager" "$@"\n', 0o755);
  write(path.join(app, 'advance-download-manager.desktop'), desktop('advance-download-manager %U'));
  put(ICON, path.join(app, 'advance-download-manager.png'));
  const tool = path.join(work, 'appimagetool.AppImage');
  const r = await fetch(`https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-${a}.AppImage`);
  if (!r.ok) throw new Error('appimagetool download failed: HTTP ' + r.status);
  fs.writeFileSync(tool, Buffer.from(await r.arrayBuffer()), { mode: 0o755 });
  const file = path.join(out, `Advance_Download_Manager-${v}-${a}.AppImage`);
  run(tool, ['--no-appstream', app, file], { env: { ...process.env, ARCH: a, APPIMAGE_EXTRACT_AND_RUN: '1' } });
  made.push(file);
}

(async () => {
  if (process.platform === 'linux') {
    tarball('linux');
    if (!process.argv.includes('--no-deb')) deb();
    if (!process.argv.includes('--no-rpm')) rpm();
    if (!process.argv.includes('--no-appimage')) await appimage();
  } else if (process.platform === 'darwin') tarball('macos');
  else throw new Error('package-unix.js runs on Linux or macOS');
  for (const f of made) console.log(crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') + '  ' + path.basename(f));
})().catch(e => { console.error(e); process.exit(1); });
