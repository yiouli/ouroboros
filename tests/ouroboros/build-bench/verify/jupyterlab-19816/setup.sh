set -e
# jlpm, the project's own yarn, comes with jupyter-builder.
[ -d /work/venv-jlab ] || { uv venv -q -p 3.12 /work/venv-jlab; uv pip install -q -p /work/venv-jlab/bin/python 'jupyter-builder>=1.1.1'; }
export PATH=/work/venv-jlab/bin:$PATH
jlpm install
# The tests load the compiled packages. tsc rebuilds only those whose sources or dependencies changed.
node node_modules/typescript/bin/tsc -b testutils packages/{codemirror,codemirror-extension,toc,markedparser-extension,rendermime,cells,fileeditor,markdownviewer}
