set -eu
export CARGO_HOME=/work/cargo RUSTUP_HOME=/work/rustup
export PATH="/work/git/bin:/work/cargo/bin:/work/py-8017/bin:$PATH"
if [ ! -f /work/tools-8017 ]; then
  apt-get update -q
  apt-get install -yq --no-install-recommends build-essential curl git mold gnupg gpgsm openssh-client python3-venv pkg-config xz-utils zlib1g-dev
  curl -fsSL --retry 3 https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none
  # The compiler of the CI's test job, and the stable and nightly of the day of the merge for its lint jobs.
  rustup toolchain install 1.97.1 --profile minimal
  rustup toolchain install 1.99.0 --profile minimal -c clippy
  rustup toolchain install nightly-2026-11-01 --profile minimal -c rustfmt
  curl -fsSL --retry 3 "https://get.nexte.st/0.9.113/$(uname -m | sed 's/x86_64/linux/;s/aarch64/linux-arm/')" | tar -xz -C /work/cargo/bin
  # jj needs git 2.42 or newer; Debian has 2.39.
  curl -fsSL --retry 3 https://mirrors.edge.kernel.org/pub/software/scm/git/git-2.53.0.tar.xz | tar -xJ -C /tmp
  make -C /tmp/git-2.53.0 -j"$(nproc)" prefix=/work/git NO_CURL=1 NO_EXPAT=1 NO_GETTEXT=1 NO_OPENSSL=1 NO_PERL=1 NO_TCLTK=1 install > /tmp/git-build.log 2>&1 || { tail -n 20 /tmp/git-build.log; exit 1; }
  python3 -m venv /work/py-8017
  /work/py-8017/bin/pip install -q rumdl==0.2.78 'codespell[toml]==2.4.1'
  touch /work/tools-8017
fi
cargo +1.97.1 build --config .cargo/config-ci.toml --all-features -p jj-cli --bin jj
target/debug/jj --version
