# Runs inside the Ubuntu folder: builds the change as the project's CI does, uses the app, then runs the project's own checks.
cd /src/rnote; B=_mesonbuild
meson setup $([ -f $B/build.ninja ] && echo --reconfigure) --prefix=/usr -Dprofile=devel -Dci=true -Dcli=true $B > /tmp/keep-meson.log 2>&1 || tail -30 /tmp/keep-meson.log
rm -f $B/{,target/debug/}{rnote,rnote-cli}
for t in ui cli; do meson compile $t-cargo-build -C $B > /tmp/keep-build-$t.log 2>&1 || { grep -A12 '^error' /tmp/keep-build-$t.log | head -60; }; done

if [ -x $B/target/debug/rnote ] && [ -x $B/target/debug/rnote-cli ]; then
  export RNOTE=$PWD/$B/target/debug/rnote RNOTE_CLI=$PWD/$B/target/debug/rnote-cli GSETTINGS_SCHEMA_DIR=/opt/schemas BASE_SCHEMA=/opt/verify/base.gschema.xml
  export DISPLAY=:7 XDG_RUNTIME_DIR=/run/harness
  rm -rf $GSETTINGS_SCHEMA_DIR /home/* /run/run-*; mkdir -p $GSETTINGS_SCHEMA_DIR $XDG_RUNTIME_DIR ~/.config/openbox
  cp $B/crates/rnote-ui/data/*.gschema.xml $GSETTINGS_SCHEMA_DIR; glib-compile-schemas $GSETTINGS_SCHEMA_DIR
  echo '<openbox_config xmlns="http://openbox.org/3.4/rc"><applications><application type="normal"><maximized>yes</maximized></application></applications></openbox_config>' > ~/.config/openbox/rc.xml
  rm -f /tmp/.X7-lock; Xvfb :7 -screen 0 1280x900x24 > /tmp/keep-xvfb.log 2>&1 & X=$!
  sleep 2; openbox > /tmp/keep-openbox.log 2>&1 & O=$!
  sleep 1
  timeout 40m dbus-run-session -- python3 /opt/verify/checks.py $ONLY 2> /tmp/keep-checks.log
  grep -vE 'dbus-daemon|dbind|^$|SpiRegistry' /tmp/keep-checks.log | tail -60
  kill $O $X; wait $O $X 2>/dev/null
else
  for c in draft-kept draft-comes-back names-fit-windows later-strokes-kept several-drafts-kept saved-documents off-means-off saved-draft-goes discarded-draft-goes second-power-cut; do echo "CHECK $c fail the change does not build"; done
fi
[ -n "$ONLY" ] && exit

# What the required CI job runs: formatting, tests, and the opening of old files. Its lint step may fail there, so it is left out.
bad=
step() { local n=$1; shift; "$@" > /tmp/keep-step.log 2>&1 || { echo "== $n"; tail -40 /tmp/keep-step.log; bad="$bad $n"; }; }
step format rustfmt --check --edition 2024 $(find crates -name '*.rs') # cargo fmt needs /proc, which this folder lacks
step meson-test meson test -C $B
step cargo-test meson compile cargo-test -C $B
step file-compatibility $B/target/debug/rnote-cli test misc/file-tests/*.rnote
echo "CHECK project-ci $([ -z "$bad" ] && echo pass || echo "fail these steps fail:$bad")"
