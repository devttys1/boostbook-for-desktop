#!/bin/bash
# Builds the standalone downloads, each with its own Python, into dist/:
#   Boostbook-for-Desktop-<version>-macOS.zip     Boostbook for Desktop.app, Apple silicon and Intel
#   Boostbook-for-Desktop-<version>-macOS.dmg     the same, to drag to Applications (only when notarised)
#   install-mac.sh                                 the one-line installer for that zip
#   Boostbook-for-Desktop-<version>-Windows.zip     64-bit (x64; also runs on Windows on ARM)
#   Boostbook-for-Desktop-<version>-Linux.tar.gz    x86_64 and aarch64 (glibc)
# <version> is bmw_service_manager.__version__, e.g. 1.0.1.
# Runs on a Mac or Linux (x86_64 or arm64) with curl, tar and zip; the tests need Python with pytest and Node. The macOS
# download needs a Mac with the Xcode command line tools (swiftc, lipo, codesign).
#   packaging/build.sh                  all three
#   packaging/build.sh macOS            just one
# it builds from the committed files only (git archive HEAD of an allow-list), refuses a tree with
# uncommitted or untracked files in the app or packaging, checks each Python runtime against the SHA-256
# pinned below (python-build-standalone's SHA256SUMS for the release), and installs the packages with
# pip --require-hashes.
# Before building, the web app's tests run (packaging/test-gate.sh; WAIVE_TESTS="why" skips them).
set -euo pipefail
cd "$(dirname "$0")/.."

# Portable CPython builds: https://github.com/astral-sh/python-build-standalone
PBS_RELEASE=20261013
PY_VERSION=3.13.16
PBS_URL="https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_RELEASE"
CACHE="${CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/bmw-service-manager-build}"
TARGETS="${*:-macOS Windows Linux}"

# What goes into a download, from HEAD: the app's modules and pages, and the packaging files the build
# uses. Nothing else in the repository, and nothing that isn't committed.
SOURCES=(':(glob)bmw_service_manager/*.py' bmw_service_manager/static packaging/start.py packaging/requirements.txt
         packaging/launchers packaging/readme/LICENSE.md packaging/macos)
if [ -n "$(git status --porcelain --untracked-files=all -- bmw_service_manager packaging)" ]; then
    git status --short --untracked-files=all -- bmw_service_manager packaging >&2
    echo "Uncommitted or untracked files above: commit or remove them first. The downloads are built from HEAD only." >&2
    exit 1
fi
# The web app's tests (packaging/test-gate.sh: tests/js and pytest, the browser tests included) pass before anything
# is built. PYTEST names the pytest to use (default python3 -m pytest, with the app's dev and ui extras);
# WAIVE_TESTS="why" skips them and prints the reason.
if [ -n "${WAIVE_TESTS:-}" ]; then
    echo "Tests WAIVED for this build: $WAIVE_TESTS"
else
    packaging/test-gate.sh . || { echo "The tests failed or couldn't run: nothing was built." >&2; exit 1; }
fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
SRC="$WORK/src"
mkdir -p "$SRC" "$CACHE" dist
# The downloads are public: files a private checkout lists in tools/private-only.txt stay out of them (a public
# checkout has neither the list nor the files).
EXCLUDE=()
if [ -f tools/private-only.txt ]; then
    while read -r f; do case "$f" in "" | \#*) ;; *) EXCLUDE+=(":(exclude)$f") ;; esac; done < tools/private-only.txt
fi
git archive --format=tar HEAD -- "${SOURCES[@]}" ${EXCLUDE[@]+"${EXCLUDE[@]}"} | tar -x -C "$SRC"
# the downloads are published too, so internal ticket numbers leave their copy of the sources, as
# tools/publish-web.sh's (SCRUB_TICKETS=0 keeps them). The public repository has no scrubber and nothing to scrub.
if [ "${SCRUB_TICKETS:-1}" = 1 ] && [ -f tools/scrub_tickets.py ]; then
    python3 tools/scrub_tickets.py --tree "$SRC"
    python3 tools/scrub_tickets.py --tree "$SRC" --check || { echo "Ticket references above: nothing was built." >&2; exit 1; }
fi
# The sources going into the downloads pass the same scan as the public tree (denylist, addresses, positions, internal
# words), with PUBLIC_SCAN=<private checkout>/tools/public-scan.sh when building from the public working copy.
# A checkout without the scanner (anyone else's) builds without it; asked for and failing, nothing is built.
PUBLIC_SCAN="${PUBLIC_SCAN:-$([ -x tools/public-scan.sh ] && echo tools/public-scan.sh)}"
if [ -n "$PUBLIC_SCAN" ]; then
    "$PUBLIC_SCAN" --tree "$SRC" || { echo "The scan found the above in the downloads' sources: nothing was built." >&2; exit 1; }
fi
VERSION="$(sed -n 's/^__version__ = "\(.*\)"/\1/p' "$SRC/bmw_service_manager/__init__.py")"
NAME="Boostbook-for-Desktop-$VERSION"
# Archives don't name the builder's account: owner root, no extra uid/gid fields in zips (-X).
if tar --version 2>/dev/null | grep -q GNU; then TAR_ANON="--owner=0 --group=0 --numeric-owner"
else TAR_ANON="--uid 0 --gid 0 --uname root --gname root"; fi

triple() {  # runtime folder name -> python-build-standalone target
    case "$1" in
        macos-arm64) echo aarch64-apple-darwin ;;
        macos-x86_64) echo x86_64-apple-darwin ;;
        windows-x86_64) echo x86_64-pc-windows-msvc ;;
        linux-x86_64) echo x86_64-unknown-linux-gnu ;;
        linux-aarch64) echo aarch64-unknown-linux-gnu ;;
    esac
}

runtime_sha256() {  # runtime name -> SHA-256 of its archive, from the release's SHA256SUMS
    case "$1" in
        macos-arm64) echo 16a5332fb0dcb77f163fc8f8cbccd95be1644cc53e68e5d2a79f50afd6680a0e ;;
        macos-x86_64) echo f507ae04eb7747cd97cb484e8c5d83936cbfc52d9b08a1f35c00b47c707b1ae1 ;;
        windows-x86_64) echo 7aba3985d4cee1c7cacb963ca6aa08a5d3e695d7f9609d9fabc56f22ddcf5a06 ;;
        linux-x86_64) echo d0080766b6b74aeb81e1949ef0d9a20e6c17f7b160fb295a69b936ccb17660be ;;
        linux-aarch64) echo 69a30ed26198178732c37b8de0b6b5191479fbacfe526954da776befe38f18e7 ;;
        *) echo "no pinned hash for runtime $1" >&2; return 1 ;;
    esac
}

sha256_of() {
    if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d" " -f1; else shasum -a 256 "$1" | cut -d" " -f1; fi
}

download() {  # runtime name -> its archive in $CACHE (downloaded once, checked every time)
    local file want got
    file="$CACHE/cpython-$PY_VERSION+$PBS_RELEASE-$(triple "$1")-install_only_stripped.tar.gz"
    want="$(runtime_sha256 "$1")"
    if [ ! -s "$file" ]; then
        echo "Downloading $(basename "$file")" >&2
        curl -fsSL --retry 3 -o "$file.part" "$PBS_URL/$(basename "$file")"
        mv "$file.part" "$file"
    fi
    got="$(sha256_of "$file")"
    if [ "$got" != "$want" ]; then
        rm -f "$file"
        echo "$(basename "$file"): SHA-256 $got, expected $want. Deleted it; nothing was built." >&2
        exit 1
    fi
    echo "$file"
}

fetch() {  # runtime name -> unpacked and trimmed into $WORK/runtimes/<name>/python
    local archive
    archive="$(download "$1")"
    mkdir -p "$WORK/runtimes/$1"
    tar -xzf "$archive" -C "$WORK/runtimes/$1"
    trim "$WORK/runtimes/$1/python"
}

trim() {  # leaves out what the app never uses: Tk, IDLE, the test suite, pip, headers
    local py="$1" lib
    # Windows has python.exe (test for that, not for Lib: macOS disks ignore case).
    if [ -f "$py/python.exe" ]; then lib="$py/Lib"; rm -rf "$py/tcl" "$py/include" "$py/libs" "$py/Scripts" "$py"/DLLs/_tkinter.pyd "$py"/DLLs/tcl*.dll "$py"/DLLs/tk*.dll
    else lib="$(echo "$py"/lib/python3.*)"; rm -rf "$py/include" "$py/share" "$py"/lib/tcl* "$py"/lib/tk* "$py"/lib/itcl* "$py"/lib/thread* "$py"/lib/libtcl* "$py"/lib/libtk* "$py/lib/pkgconfig" "$lib"/config-* "$lib"/lib-dynload/_tkinter*; fi
    rm -rf "$lib"/{test,idlelib,tkinter,turtledemo,ensurepip,pydoc_data} "$lib"/site-packages/* \
        "$py"/bin/pip* "$py"/bin/idle* "$py"/DLLs/_test*.pyd
}

host_python() {  # a runtime that runs here, to install the pure-Python packages with
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) echo macos-arm64 ;;
        Darwin-*) echo macos-x86_64 ;;
        Linux-aarch64|Linux-arm64) echo linux-aarch64 ;;
        *) echo linux-x86_64 ;;
    esac
}

app() {  # the app and its packages -> $WORK/app
    local archive; archive="$(download "$(host_python)")"
    mkdir -p "$WORK/hostpy"
    tar -xzf "$archive" -C "$WORK/hostpy"  # untrimmed: it has pip
    rm -rf "$WORK/app" && mkdir -p "$WORK/app"
    "$WORK/hostpy/python/bin/python3" -m pip install -q --disable-pip-version-check --no-compile --no-deps \
        --require-hashes --no-cache-dir --target "$WORK/app/vendor" -r "$SRC/packaging/requirements.txt"
    rm -rf "$WORK"/app/vendor/markupsafe/_speedups.* "$WORK/app/vendor/bin" "$WORK/app/vendor/share"
    cp -R "$SRC/bmw_service_manager" "$WORK/app/"
    find "$WORK/app" -name __pycache__ -prune -exec rm -rf {} +
    cp "$SRC/packaging/start.py" "$WORK/app/"
}

bundle() {  # OS, runtimes...
    local os="$1"; shift
    local dir="$WORK/out/$os/Boostbook for Desktop"
    rm -rf "$WORK/out/$os" && mkdir -p "$dir/runtime"
    for r in "$@"; do
        [ -d "$WORK/runtimes/$r" ] || fetch "$r"
        cp -R "$WORK/runtimes/$r" "$dir/runtime/$r"
    done
    cp -R "$WORK/app" "$dir/app"
    sed "s/{{VERSION}}/$VERSION/g" "$SRC/packaging/launchers/README-$os.txt" > "$dir/READ ME FIRST.txt"
    cp "$SRC/packaging/readme/LICENSE.md" "$dir/LICENSE.md"
    case "$os" in
        macOS) cp "$SRC"/packaging/launchers/*.command "$dir/" ;;
        Windows) cp "$SRC"/packaging/launchers/*.bat "$dir/" ;;
        Linux) cp "$SRC"/packaging/launchers/*.sh "$dir/" ;;
    esac
    (cd "$WORK/out/$os" && case "$os" in
        Linux) rm -f "$OLDPWD/dist/$NAME-Linux.tar.gz"; COPYFILE_DISABLE=1 tar --no-xattrs $TAR_ANON -czf "$OLDPWD/dist/$NAME-Linux.tar.gz" "Boostbook for Desktop" ;;
        *) rm -f "$OLDPWD/dist/$NAME-$os.zip"; zip -qryX "$OLDPWD/dist/$NAME-$os.zip" "Boostbook for Desktop" ;;
    esac)
    ls -l dist/"$NAME-$os".*
}

# MARK: Developer ID and notarisation
# With a "Developer ID Application" certificate in the keychain (DEVELOPER_ID="Developer ID
# Application: … (TEAM)" picks one) and an App Store Connect API key
# (~/.appstoreconnect/boostbook.env: ASC_KEY_ID, ASC_ISSUER_ID; the .p8 in private_keys/), the
# Mac app is signed under the hardened runtime, notarised, stapled, and put in a
# drag-to-Applications DMG too. Without them it's signed ad hoc, as before, and the build says
# what's missing.
ASC_ENV="${ASC_ENV:-$HOME/.appstoreconnect/boostbook.env}"

developer_id() {  # the signing identity, or fail
    if [ -n "${DEVELOPER_ID:-}" ]; then echo "$DEVELOPER_ID"; return; fi
    security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1 | grep .
}

notary_key() {  # "path id issuer" of the API key, or fail
    # shellcheck disable=SC1090
    [ -f "$ASC_ENV" ] && . "$ASC_ENV"
    [ -n "${ASC_KEY_ID:-}" ] && [ -n "${ASC_ISSUER_ID:-}" ] || return 1
    local key="${ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8}"
    [ -f "$key" ] && echo "$key $ASC_KEY_ID $ASC_ISSUER_ID"
}

missing_for_notarising() {
    local why=()
    developer_id >/dev/null || why+=("no Developer ID Application certificate in this Mac's keychain (the Account Holder creates one at developer.apple.com > Certificates)")
    notary_key >/dev/null || why+=("no App Store Connect API key in $ASC_ENV (ASC_KEY_ID, ASC_ISSUER_ID and its AuthKey .p8)")
    local IFS=";"; echo "${why[*]}"
}

sign_developer_id() {  # app: every Mach-O inside first, then the app, under the hardened runtime
    local app="$1" id; id="$(developer_id)"
    # The Python runtimes: libraries, extension modules, then the interpreters (with the one
    # entitlement they need), innermost first, as Apple asks for nested code.
    find "$app/Contents/Resources" -type f \( -name "*.dylib" -o -name "*.so" \) -print0 \
        | xargs -0 codesign --force --timestamp --options runtime --sign "$id"
    find "$app/Contents/Resources" -type f -perm -u+x -print0 | while IFS= read -r -d "" f; do
        if file -b "$f" | grep -q "Mach-O"; then
            codesign --force --timestamp --options runtime --entitlements "$SRC/packaging/macos/python.entitlements" --sign "$id" "$f"
        fi
    done
    codesign --force --timestamp --options runtime --sign "$id" "$app"
    codesign --verify --deep --strict "$app"
}

notarise() {  # a signed .app or .dmg: send it to Apple's notary, wait, staple the ticket
    local target="$1" key id issuer upload
    read -r key id issuer <<<"$(notary_key)"
    upload="$target"
    if [ -d "$target" ]; then upload="$WORK/notarise.zip"; rm -f "$upload"; ditto -c -k --keepParent "$target" "$upload"; fi
    echo "Notarising $(basename "$target") (a few minutes)..."
    xcrun notarytool submit "$upload" --key "$key" --key-id "$id" --issuer "$issuer" --wait --timeout 30m \
        | tee "$WORK/notary.log"
    grep -q "status: Accepted" "$WORK/notary.log" || { echo "Apple didn't accept it: xcrun notarytool log <id> --key … shows why"; return 1; }
    xcrun stapler staple "$target"
}

dmg() {  # stage dir, out.dmg: the app and an Applications link to drag it to, signed and notarised
    local stage="$1" out="$2" root="$WORK/dmg"
    rm -rf "$root" && mkdir -p "$root"
    ditto "$stage/Boostbook for Desktop.app" "$root/Boostbook for Desktop.app"
    cp "$stage/READ ME FIRST.txt" "$stage/LICENSE.md" "$root/"
    ln -s /Applications "$root/Applications"
    rm -f "$out"
    hdiutil create -quiet -volname "Boostbook for Desktop" -srcfolder "$root" -fs HFS+ -format UDZO "$out"
    codesign --force --timestamp --sign "$(developer_id)" "$out"
    notarise "$out"
    spctl --assess --type open --context context:primary-signature -v "$out"
    ls -l "$out"
}

bundle_mac() {  # Boostbook for Desktop.app: a small Swift launcher, with the app and both runtimes in Resources
    command -v swiftc >/dev/null || { echo "The macOS download needs a Mac with the Xcode command line tools."; exit 1; }
    local stage="$WORK/out/macOS" app
    app="$stage/Boostbook for Desktop.app"
    rm -rf "$stage" && mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/runtime"
    for arch in arm64 x86_64; do
        swiftc -O -parse-as-library -target "$arch-apple-macos13" "$SRC/packaging/macos/Launcher.swift" -o "$WORK/launcher-$arch"
    done
    lipo -create "$WORK/launcher-arm64" "$WORK/launcher-x86_64" -output "$app/Contents/MacOS/Boostbook for Desktop"
    sed "s/{{VERSION}}/$VERSION/g" "$SRC/packaging/macos/Info.plist" > "$app/Contents/Info.plist"
    cp "$SRC/packaging/macos/AppIcon.icns" "$app/Contents/Resources/"
    cp -R "$WORK/app" "$app/Contents/Resources/app"
    for r in macos-arm64 macos-x86_64; do
        [ -d "$WORK/runtimes/$r" ] || fetch "$r"
        cp -R "$WORK/runtimes/$r" "$app/Contents/Resources/runtime/$r"
    done
    local notarised=""
    if developer_id >/dev/null && notary_key >/dev/null; then
        sign_developer_id "$app" && notarise "$app" && notarised=1
    else
        codesign --force --deep --sign - "$app"  # ad hoc: Apple silicon runs only signed code
        echo "Signed ad hoc, not notarised: $(missing_for_notarising)" >&2
    fi
    sed "s/{{VERSION}}/$VERSION/g" "$SRC/packaging/launchers/README-macOS.txt" > "$stage/READ ME FIRST.txt"
    cp "$SRC/packaging/readme/LICENSE.md" "$stage/LICENSE.md"
    rm -f "dist/$NAME-macOS.zip"
    (cd "$stage" && zip -qryX "$OLDPWD/dist/$NAME-macOS.zip" "Boostbook for Desktop.app" "READ ME FIRST.txt" LICENSE.md)
    if [ -n "$notarised" ]; then dmg "$stage" "dist/$NAME-macOS.dmg"; fi
    sed "s/{{VERSION}}/$VERSION/g" "$SRC/packaging/macos/install-mac.sh" > dist/install-mac.sh
    chmod +x dist/install-mac.sh
    ls -l "dist/$NAME-macOS.zip" dist/install-mac.sh
}

app
for t in $TARGETS; do
    case "$t" in
        macOS) bundle_mac ;;
        Windows) bundle Windows windows-x86_64 ;;
        Linux) bundle Linux linux-x86_64 linux-aarch64 ;;
        *) echo "unknown target $t (macOS, Windows or Linux)"; exit 1 ;;
    esac
done
