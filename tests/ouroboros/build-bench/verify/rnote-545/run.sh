ROOT=/work/rnote-root
mkdir -p $ROOT/src/rnote $ROOT/opt/verify
# The build writes config.rs among the sources. By content, so that only what differs from the change tested before is built again.
rsync -rlpc --delete --exclude=/_mesonbuild --exclude=/.git --exclude=/crates/rnote-ui/src/config.rs ./ $ROOT/src/rnote/
rsync -a --delete "$VERIFY/files/" $ROOT/opt/verify/
git show "$BASE:crates/rnote-ui/data/app.gschema.xml.in" > $ROOT/opt/verify/base.gschema.xml
chroot $ROOT env -i HOME=/root LANG=C.UTF-8 PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin bash /opt/verify/inside.sh
