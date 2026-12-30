# Rnote needs GTK 4.22, libadwaita 1.9 and GLib 2.88. Debian bookworm is years older, so Rnote is built and run in a folder that
# holds an Ubuntu 26.04 system, entered with chroot.
set -eo pipefail
ROOT=/work/rnote-root UBUNTU=26.04.1 RUST=1.99.0 NEXTEST=0.9.154
export DEBIAN_FRONTEND=noninteractive
[ -f $ROOT/.ready ] && exit 0
rm -rf $ROOT; mkdir -p $ROOT
apt-get update -q >/dev/null
apt-get install -y -q --no-install-recommends curl ca-certificates xz-utils rsync >/dev/null
fetch() { curl -fsSL --retry 5 "$1"; }
fetch https://cdimage.ubuntu.com/ubuntu-base/releases/26.04/release/ubuntu-base-$UBUNTU-base-amd64.tar.gz | tar -xz -C $ROOT
cp /etc/resolv.conf $ROOT/etc/
for d in "null 1 3" "zero 1 5" "full 1 7" "random 1 8" "urandom 1 9" "tty 5 0"; do set -- $d; [ -e $ROOT/dev/$1 ] || mknod -m 666 $ROOT/dev/$1 c $2 $3; done
mkdir -p $ROOT/dev/shm
chroot $ROOT apt-get update -q >/dev/null
# The project's own list for Ubuntu (justfile), then what drives the app. dbus-x11 stands in for dbus-user-session, which needs systemd and /proc.
chroot $ROOT apt-get install -y -q --no-install-recommends \
  build-essential clang libclang-dev python3 cmake meson git appstream gettext desktop-file-utils shared-mime-info libgtk-4-dev libadwaita-1-dev \
  libasound2-dev libappstream-dev libxml2-dev ca-certificates \
  xvfb openbox xdotool imagemagick dbus dbus-x11 at-spi2-core python3-gi gir1.2-atspi-2.0 fonts-cantarell adwaita-icon-theme gsettings-desktop-schemas libgl1-mesa-dri
for c in rustc cargo rust-std rustfmt; do
  n=$c-$RUST-x86_64-unknown-linux-gnu
  fetch https://static.rust-lang.org/dist/$n.tar.xz | tar -xJ -C /work
  /work/$n/install.sh --prefix=$ROOT/usr/local --disable-ldconfig >/dev/null
  rm -r /work/$n
done
chroot $ROOT ldconfig
# Without /proc in the folder, Rust's wrapper around its linker can't find itself.
LLD=/usr/local/lib/rustlib/x86_64-unknown-linux-gnu/bin
printf '#!/bin/sh\nexec %s/rust-lld -flavor gnu "$@"\n' $LLD > $ROOT$LLD/gcc-ld/ld.lld
fetch https://get.nexte.st/$NEXTEST/linux | tar -xz -C $ROOT/usr/local/bin
install -m 755 "$VERIFY/files/bwrap" $ROOT/usr/bin/bwrap
touch $ROOT/.ready
