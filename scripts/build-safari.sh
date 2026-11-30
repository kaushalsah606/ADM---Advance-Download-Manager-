#!/bin/sh
# Safari (macOS): wraps dist/safari (from scripts/build-extensions.js) into a Safari Web Extension app with Apple's
# converter, builds it, and zips the app to release/. Needs Xcode (the GitHub macOS runners have it).
# The app is not signed with an Apple Developer ID: in Safari, turn on Develop > Allow Unsigned Extensions (Safari
# Settings > Advanced > Show features for web developers), open the app once, then enable the extension in
# Safari Settings > Extensions.
# Safari does not give extensions a downloads API: the extension sends links, pages and videos from the right-click
# menu and the toolbar button, but cannot take over downloads the browser starts.
set -eu
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./package.json').version")
NAME="Advance Download Manager for Safari"
OUT=build/safari
rm -rf "$OUT" && mkdir -p "$OUT" release
[ -f dist/safari/manifest.json ] || node scripts/build-extensions.js
xcrun safari-web-extension-converter dist/safari --project-location "$OUT" --app-name "$NAME" \
  --bundle-identifier com.advance-download-manager.safari --swift --macos-only --copy-resources --no-open --no-prompt --force
PROJ=$(find "$OUT" -name '*.xcodeproj' -maxdepth 3 | head -n 1)
# the converter names the app after --app-name (com.advance-download-manager.Advance-Download-Manager-for-Safari) but the
# extension after --bundle-identifier (…safari.Extension); Xcode needs the extension's to start with the app's
perl -pi -e 's/(PRODUCT_BUNDLE_IDENTIFIER = )"?(?!com\.advance-download-manager\.safari\.Extension\b)[^";]+"?;/${1}com.advance-download-manager.safari;/' "$PROJ/project.pbxproj"
grep -h 'PRODUCT_BUNDLE_IDENTIFIER' "$PROJ/project.pbxproj" | sort | uniq -c
xcodebuild -project "$PROJ" -alltargets -configuration Release SYMROOT="$PWD/$OUT/products" \
  CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="" MARKETING_VERSION="$VERSION" build
APP=$(find "$OUT/products" -name '*.app' -maxdepth 3 | head -n 1)
test -d "$APP/Contents/PlugIns" || { echo "no extension inside $APP"; exit 1; }
ditto -c -k --keepParent "$APP" "release/advance-download-manager-safari-$VERSION.zip"
echo "built release/advance-download-manager-safari-$VERSION.zip"
