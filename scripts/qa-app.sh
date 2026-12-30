#!/bin/sh
# Runs the built Grooviq.app for QA without sound and without the owner's data.
#
# GROOVIQ_AUDIO=null: the engine opens no audio device; it runs in real time and its sound is
# discarded. HOME and CFFIXED_USER_HOME point at a throwaway folder, so settings, autosaves,
# recovery files, backups and WebKit data land there, never in the owner's Library.
#
#   QA_HOME=<dir>  reuse this folder (kept afterwards), e.g. to relaunch after a Force Quit.
#   APP=<path>     the .app to run (default: the release build).
#   QA_STEP_FRAMES=1  capture pending frames in hidden automation for qa-driver-step-frame.
#
# Runs in the foreground until the app quits; a folder it made itself is removed then. INT or
# TERM to this script stops the app first.
set -eu

app=${APP:-target/release/bundle/macos/Grooviq.app}
unset GROOVIQ_QA_PRESENT GROOVIQ_QA_STEP_FRAMES
if [ "${QA_STEP_FRAMES:-0}" != 0 ]; then
	if [ "$QA_STEP_FRAMES" != 1 ] || [ "${QA_AUTOMATION:-0}" != 1 ] || [ "${QA_PRESENT:-0}" != 0 ]; then
		echo 'QA frame stepping requires hidden QA automation (QA_STEP_FRAMES=1 QA_AUTOMATION=1 QA_PRESENT=0).' >&2
		exit 2
	fi
	export GROOVIQ_QA_STEP_FRAMES=1
fi
refuse_presentation() {
	echo "QA presentation refused: $1" >&2
	exit 2
}
case ${QA_PRESENT:-0} in
0) unset GROOVIQ_QA_ROLL_PLACEMENT ;;
1)
	[ -t 0 ] && [ "${QA_ROLL_HAND_CHECK:-0}" = 1 ] && [ "${QA_AUTOMATION:-0}" = 1 ] &&
		[ "${GROOVIQ_AUDIO:-}" = null ] ||
		refuse_presentation 'run make qa-roll-hand-check in a terminal'
	[ -n "${QA_HOME:-}" ] && [ -d "$QA_HOME" ] ||
		refuse_presentation 'a private temporary QA_HOME is required'
	temp_root=$(cd /tmp && pwd -P)
	[ "$(cd "${TMPDIR:-/tmp}" && pwd -P)" = "$temp_root" ] ||
		refuse_presentation 'the hand check uses the system temporary directory'
	case "$QA_HOME" in
	"$temp_root"/*) ;;
	*) refuse_presentation 'QA_HOME must be inside the canonical temporary directory' ;;
	esac
	[ "$(cd "$QA_HOME" && pwd -P)" = "$QA_HOME" ] &&
		[ "$(/usr/bin/stat -f '%u %Lp' "$QA_HOME")" = "$(id -u) 700" ] ||
		refuse_presentation 'QA_HOME must be canonical, owned, and mode 0700'
	[ -d "$app" ] || refuse_presentation 'the separate QA Roll bundle is missing'
	app=$(cd "$app" && pwd -P)
	case "$app/" in
	*/Applications/*) refuse_presentation 'use a disposable bundle outside Applications' ;;
	esac
	identifier=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist") ||
		refuse_presentation 'bundle identifier could not be read'
	[ "$identifier" = io.github.yuriimurha.grooviq.qa-roll ] ||
		refuse_presentation 'use the separate QA Roll bundle'
	export GROOVIQ_QA_PRESENT=1
	;;
*) refuse_presentation 'QA_PRESENT must be 0 or 1' ;;
esac

if [ ! -d "$app" ]; then
	echo "No $app. Run make build-app first." >&2
	exit 1
fi
exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")

if [ -n "${QA_HOME:-}" ]; then
	home=$QA_HOME
	mkdir -p "$home"
	owned=0
else
	tmp=${TMPDIR:-/tmp}
	qa_template=grooviq-qa.XXXXXX
	# The Unix socket path includes this home, so automation needs a short basename.
	if [ "${QA_AUTOMATION:-0}" = 1 ]; then qa_template=gq.XXXXXX; fi
	home=$(mktemp -d "${tmp%/}/$qa_template")
	owned=1
fi
if [ "${QA_AUTOMATION:-0}" = 1 ]; then
	home=$(cd "$home" && pwd -P)
	export GROOVIQ_QA_DRIVER=1
fi
cleanup() {
	if [ "$owned" = 1 ]; then
		rm -rf "$home"
	fi
}
trap cleanup EXIT

echo "Silent QA run: $app (GROOVIQ_AUDIO=null), home $home"
GROOVIQ_AUDIO=null HOME="$home" CFFIXED_USER_HOME="$home" /usr/bin/python3 -I -c '
import os,sys,time
with open(os.environ["HOME"]+"/start","w") as f:
    f.write(str(time.time_ns()))
os.execv(sys.argv[1],[sys.argv[1]])
' "$app/Contents/MacOS/$exe" &
child=$!
# Ctrl+C or a kill of this script ends the app too (a background child ignores SIGINT), and
# the folder is cleaned only once the app is gone.
trap 'kill -TERM "$child" 2>/dev/null' INT TERM
# A trapped signal interrupts `wait` before the app has ended: wait again until it has, and
# keep the status of the wait that saw it end.
status=0
wait "$child" || status=$?
while kill -0 "$child" 2>/dev/null; do
	if wait "$child"; then status=0; else status=$?; fi
done
exit "$status"
