OUT=$(dirname "$ADAPTER")
BIN=$PWD/node_modules/.bin
say() { if [ "$2" = 0 ]; then echo "CHECK $1 pass"; else echo "CHECK $1 fail $(echo "$3" | tr '\n' ' ' | cut -c1-1200)"; fi; }

cp "$VERIFY"/files/verify-* packages/toc/test/
for part in toc editor
do (cd packages/toc && timeout 6m "$BIN/jest" "test/verify-$part.spec.ts" --reporters default --json --outputFile="$OUT/$part.json"); done
node "$VERIFY/files/report.mjs" "$OUT/toc.json" "$OUT/editor.json"
rm packages/toc/test/verify-*

# The project's own tests as they were at the base; the one that pins the syntax tree of a multi-line block is left out.
git checkout -q "$BASE" -- packages/{codemirror,toc,rendermime,markdownviewer,fileeditor,cells}/test
own() { (cd "packages/$1" && timeout 6m "$BIN/jest" --reporters default -t "${3:-^(?!.*Block math \\$\\$ on multilines)}" "$2") > "$OUT/own-$1.log" 2>&1 || failed="$failed $1: $(grep -E '●.*›|FAIL|error TS' "$OUT/own-$1.log" | sort -u | head -5)"; }
failed=
own codemirror 'mathparser|editor|extension|factory'
own toc .
own rendermime 'latex|mimemodel'
own markdownviewer .
own fileeditor widget
own cells widget MarkdownCell
say existing-tests "$([ -z "$failed" ]; echo $?)" "$failed"
git reset -q --hard; git clean -fdq

from=$BASE; [ "$CHANGE" != real ] || from=HEAD~1
files=$(git diff --name-only --diff-filter=AM "$from" HEAD -- 'packages/*.ts' 'packages/*.tsx' 'galata/*.ts')
[ "$CHANGE" != real ] || files="$files packages/codemirror/src/extensions/ipython-md.ts packages/codemirror/test/mathparser.spec.ts"
problems=
if [ -n "$files" ]; then
  problems=$("$BIN/prettier" --check $files 2>&1) && problems= || problems="prettier: $problems"
  for config in eslint.config.mjs eslint.config.typecheck.mjs
  do found=$("$BIN/eslint" --quiet --config $config $files 2>&1) || problems="$problems $config: $found"; done
fi
say lint "$([ -z "$problems" ]; echo $?)" "$problems"
