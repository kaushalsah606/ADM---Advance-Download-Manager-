'use strict';
// Writes release/advance-download-manager.rb, a Homebrew formula for the two macOS builds (Apple Silicon and Intel).
//   node scripts/homebrew-formula.js <arm64.tar.gz> <x64.tar.gz>
// It downloads the tarballs of the release that carries them; put it in a tap (a repository named homebrew-tap) to install:
//   brew install <github user>/tap/advance-download-manager
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const pkg = require('../package.json');
const [arm, intel] = process.argv.slice(2);
if (!arm || !intel) { console.error('usage: homebrew-formula.js <macos-arm64.tar.gz> <macos-x64.tar.gz>'); process.exit(1); }
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const base = `https://github.com/kaushalsah606/Advance-Download-Manager-ADM-/releases/download/v${pkg.version}`;
const formula = `class AdvanceDownloadManager < Formula
  desc "Download manager: segmented, resumable HTTP(S), FTP(S), SFTP, BitTorrent and videos"
  homepage "https://github.com/kaushalsah606/Advance-Download-Manager-ADM-"
  version "${pkg.version}"
  license "MIT"

  on_arm do
    url "${base}/${path.basename(arm)}"
    sha256 "${sha(arm)}"
  end
  on_intel do
    url "${base}/${path.basename(intel)}"
    sha256 "${sha(intel)}"
  end

  def install
    bin.install "advance-download-manager"
  end

  service do
    run [opt_bin/"advance-download-manager", "--no-open"]
    keep_alive false
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/advance-download-manager --version")
  end
end
`;
const out = process.env.ADM_RELEASE_DIR ? path.resolve(process.env.ADM_RELEASE_DIR) : path.join(__dirname, '..', 'release');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'advance-download-manager.rb'), formula);
console.log('wrote', path.join(out, 'advance-download-manager.rb'));
