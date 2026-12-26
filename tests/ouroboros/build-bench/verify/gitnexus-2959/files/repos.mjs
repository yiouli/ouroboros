// The repositories graph.mjs indexes. Each pairs an import of something outside the repository with a decoy (a file whose
// path ends the way the import does) and an import of something inside it.
const kt = (pkg, body, imports = []) => `package ${pkg}\n\n${imports.map((i) => `import ${i}\n`).join("")}\n${body}\n`;
const php = (ns, body, uses = []) => `<?php\nnamespace ${ns};\n\n${uses.map((u) => `use ${u};\n`).join("")}\n${body}\n`;
const go = (pkg, body, imports = []) => `package ${pkg}\n\n${imports.map((i) => `import "${i}"\n`).join("")}\n${body}\n`;
const composer = (o) => JSON.stringify({ name: "acme/app", ...o });
const spm = (name, targets, packages = "") => `// swift-tools-version:5.7\nimport PackageDescription\n\nlet package = Package(\n    name: "${name}",\n${packages}    targets: [\n${targets.map((t) => `        ${t},\n`).join("")}    ]\n)\n`;
const cobol = (...copies) => `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PROG.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n${copies.map((c) => `       COPY ${c}.\n`).join("")}       PROCEDURE DIVISION.\n       MAIN-PARA.\n           STOP RUN.\n`;
const REC = (n) => `       01  ${n}-REC.\n           05  ${n}-ID PIC 9(5).\n`;
const pubspec = (name, deps = "") => `name: ${name}\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\ndependencies:\n  http: ^1.0.0\n${deps}`;
const KT = "src/main/kotlin/com/example";

export const REPOS = {
  kotlin: {
    [`${KT}/testing/Assert.kt`]: kt("com.example.testing", "object Assert { fun ok() = true }"),
    [`${KT}/model/User.kt`]: kt("com.example.model", "class User(val name: String)"),
    [`${KT}/app/App.kt`]: kt("com.example.app", "fun run(u: User) { Assert.assertTrue(true) }", ["org.junit.Assert", "com.example.model.User"]),
  },
  "kotlin-shared-root": {
    [`${KT}/gson/Gson.kt`]: kt("com.example.gson", "class Gson"),
    [`${KT}/model/User.kt`]: kt("com.example.model", "class User(val name: String)"),
    [`${KT}/app/App.kt`]: kt("com.example.app", "fun run(u: User) = Gson()", ["com.google.gson.Gson", "com.example.model.User"]),
  },
  go: {
    "go.mod": "module github.com/acme/app\n\ngo 1.22\n",
    "internal/models/user.go": go("models", "type User struct{}"),
    "internal/audit/log.go": go("audit", "type Log struct{}"),
    "internal/encoding/json/json.go": go("json", "type J struct{}"),
    "internal/store/store.go": go("store", "type Store struct{}"),
    "main.go": go("main", "func main() {\n\tjson.Marshal(nil)\n\t_ = models.User{}\n\t_ = audit.Log{}\n\t_ = store.Store{}\n}", ["encoding/json", "github.com/vendor/dep/internal/models", "github.com/acme/app-tools/internal/audit", "github.com/acme/app/internal/store"]),
  },
  "go-v2": {
    "go.mod": "module example.com/mod/v2\n\ngo 1.22\n",
    "internal/models/user.go": go("models", "type User struct{}"),
    "main.go": go("main", "func main() { _ = models.User{} }", ["example.com/mod/v2/internal/models"]),
  },
  "go-monorepo": {
    "services/api/go.mod": "module example.com/api\n\ngo 1.22\n",
    "services/api/internal/models/user.go": go("models", "type User struct{}"),
    "services/api/internal/queue/queue.go": go("queue", "type Queue struct{}"),
    "services/api/main.go": go("main", "func main() {\n\t_ = models.User{}\n\t_ = queue.Queue{}\n}", ["example.com/api/internal/models", "github.com/vendor/dep/internal/queue"]),
    "services/worker/go.mod": "module example.com/worker\n\ngo 1.22\n",
    "services/worker/main.go": go("main", "func main() {}"),
  },
  php: {
    "composer.json": composer({ autoload: { "psr-4": { "App\\": "app/" } } }),
    "app/Models/User.php": php("App\\Models", "class User {}"),
    "lib/Legacy/Missing.php": php("Legacy", "class Missing {}"),
    "lib/Support/Collection.php": php("Legacy\\Support", "class Collection {}"),
    "lib/Helpers/format.php": php("Legacy\\Helpers", "function format() {}"),
    "app/Main.php": php("App", "class Main { public function run(User $u) { return new Missing(); } }", ["Vendor\\Ghost\\Missing", "Illuminate\\Support\\Collection", "function Vendor\\Helpers\\format", "App\\Models\\User"]),
  },
  "php-dev": {
    "composer.json": composer({ autoload: { "psr-4": { "App\\": ["src/", "lib/"] } }, "autoload-dev": { "psr-4": { "Tests\\": "tests/" } } }),
    "src/Models/User.php": php("App\\Models", "class User {}"),
    "lib/Extra/Tool.php": php("App\\Extra", "class Tool {}"),
    "src/Main.php": php("App", "class Main { public function run(User $u, Tool $t) {} }", ["App\\Models\\User", "App\\Extra\\Tool"]),
    "tests/Support/Factory.php": php("Tests\\Support", "class Factory {}"),
    "tests/UserTest.php": php("Tests", "class UserTest { public function f(Factory $f) {} }", ["Tests\\Support\\Factory"]),
  },
  "php-classmap": {
    "composer.json": composer({ autoload: { classmap: ["src/"] } }),
    "src/Models/User.php": php("Acme\\Models", "class User {}"),
    "src/Main.php": php("Acme", "class Main { public function run(User $u) {} }", ["Acme\\Models\\User"]),
  },
  "php-fallback-dir": {
    "composer.json": composer({ autoload: { "psr-4": { "": "./src/" } } }),
    "src/Acme/Models/User.php": php("Acme\\Models", "class User {}"),
    "src/Acme/Main.php": php("Acme", "class Main { public function run(User $u) {} }", ["Acme\\Models\\User"]),
  },
  "php-monorepo": {
    "composer.json": composer({ require: { "acme/admin": "*" }, repositories: [{ type: "path", url: "packages/admin" }], autoload: { "psr-4": { "App\\": "src/" } } }),
    "src/Main.php": php("App", "class Main { public function run(Controller $c) {} }", ["Admin\\Http\\Controller"]),
    "packages/admin/composer.json": JSON.stringify({ name: "acme/admin", autoload: { "psr-4": { "Admin\\": "src/" } } }),
    "packages/admin/src/Http/Controller.php": php("Admin\\Http", "class Controller {}"),
    "packages/admin/src/Legacy/Missing.php": php("Admin\\Legacy", "class Missing {}"),
    "packages/admin/src/Kernel.php": php("Admin", "class Kernel { public function run(Controller $c) { return new Missing(); } }", ["Admin\\Http\\Controller", "Vendor\\Ghost\\Missing"]),
  },
  "php-plain": {
    "src/Models/User.php": php("App\\Models", "class User {}"),
    "src/Main.php": php("App", "class Main { public function run(User $u) {} }", ["App\\Models\\User"]),
  },
  ruby: {
    Gemfile: "source 'https://rubygems.org'\n\ngem 'rails', '~> 7.1'\n",
    "lib/generators.rb": "class Generators\nend\n",
    "lib/helper.rb": "module Helper\nend\n",
    "lib/app/models/user.rb": "class User\nend\n",
    "lib/main.rb": "require 'rails/generators'\nrequire 'app/models/user'\nrequire_relative 'helper'\n\nclass Main\nend\n",
  },
  "ruby-hyphen": {
    Gemfile: "source 'https://rubygems.org'\n\ngem 'dry-types'\n",
    "lib/types.rb": "module Types\nend\n",
    "lib/main.rb": "require 'dry/types'\n\nclass Main\nend\n",
  },
  "ruby-path-gem": {
    Gemfile: "source 'https://rubygems.org'\n\ngem 'rails'\ngem 'my_engine', path: 'engines/my_engine'\n",
    "engines/my_engine/lib/my_engine.rb": "module MyEngine\nend\n",
    "lib/main.rb": "require 'my_engine'\n\nclass Main\nend\n",
  },
  "ruby-own-gem": {
    Gemfile: "source 'https://rubygems.org'\n\ngemspec\n",
    "Gemfile.lock": "PATH\n  remote: .\n  specs:\n    mygem (1.0.0)\n      rails\n\nGEM\n  remote: https://rubygems.org/\n  specs:\n    rails (7.1.0)\n\nPLATFORMS\n  ruby\n\nDEPENDENCIES\n  mygem!\n",
    "mygem.gemspec": "Gem::Specification.new do |s|\n  s.name = 'mygem'\n  s.version = '1.0.0'\n  s.require_paths = ['lib']\n  s.add_dependency 'rails'\nend\n",
    "lib/mygem.rb": "require 'mygem/version'\n\nmodule Mygem\nend\n",
    "lib/mygem/version.rb": "module Mygem\n  VERSION = '1.0.0'\nend\n",
  },
  "ruby-monorepo": {
    "packages/a/Gemfile": "source 'https://rubygems.org'\n\ngem 'rails'\ngem 'reports'\n",
    "packages/a/lib/generators.rb": "class Generators\nend\n",
    "packages/a/lib/main.rb": "require 'rails/generators'\n\nclass A\nend\n",
    "packages/b/Gemfile": "source 'https://rubygems.org'\n\ngem 'rake'\n",
    "packages/b/lib/reports/daily.rb": "module Reports\nend\n",
    "packages/b/lib/main.rb": "require 'reports/daily'\n\nclass B\nend\n",
  },
  "ruby-plain": {
    "lib/helpers/format.rb": "module Format\nend\n",
    "lib/main.rb": "require 'helpers/format'\n\nclass Main\nend\n",
  },
  dart: {
    "pubspec.yaml": pubspec("app"),
    "lib/http.dart": "class Http {}\n",
    "lib/models.dart": "class User {}\n",
    "lib/util.dart": "class Util {}\n",
    "lib/main.dart": "import 'package:http/http.dart';\nimport 'package:app/models.dart';\nimport 'util.dart';\n\nvoid main() { User(); Util(); }\n",
  },
  "dart-monorepo": {
    "packages/core/pubspec.yaml": pubspec("acme_core"),
    "packages/core/lib/models.dart": "class Order {}\n",
    "packages/ui/pubspec.yaml": pubspec("acme_ui", "  acme_core:\n    path: ../core\n"),
    "packages/ui/lib/http.dart": "class Http {}\n",
    "packages/ui/lib/models.dart": "class Theme {}\n",
    "packages/ui/lib/ui.dart": "import 'package:http/http.dart';\nimport 'package:acme_core/models.dart';\n\nvoid ui() { Order(); }\n",
  },
  swift: {
    "Package.swift": spm("App", ['.target(name: "Models")', '.executableTarget(name: "App", dependencies: ["Models"])']),
    "Sources/Foundation/Thing.swift": "public struct Thing {}\n",
    "Sources/Alamofire/Session.swift": "public struct Session {}\n",
    "Sources/Models/User.swift": "public struct User { public init() {} }\n",
    "Sources/App/main.swift": "import Foundation\nimport Alamofire\nimport Models\n\nlet u = User()\n",
  },
  "swift-plain": {
    "Sources/Models/User.swift": "public struct User { public init() {} }\n",
    "Sources/App/main.swift": "import Models\n\nlet u = User()\n",
  },
  // Under src/, or each package's files would share one implicit module, whose edges hide those of the imports.
  "swift-monorepo": {
    "Package.swift": spm("Tool", ['.executableTarget(name: "Tool")']),
    "Sources/Tool/main.swift": "print(1)\n",
    "src/Net/Package.swift": spm("Net", ['.target(name: "Net")']),
    "src/Net/Sources/Net/Client.swift": "public struct Client { public init() {} }\n",
    "src/Net/Sources/Foundation/Thing.swift": "public struct Thing {}\n",
    "src/Shell/Package.swift": spm("Shell", ['.target(name: "Shell", dependencies: [.product(name: "Net", package: "Net")])'], '    dependencies: [.package(path: "../Net")],\n'),
    "src/Shell/Sources/Shell/Shell.swift": "import Foundation\nimport Net\n\npublic func shell() -> Client { Client() }\n",
  },
  c: {
    "src/stdio.h": "int local_printf(void);\n",
    "include/util.h": "int util(void);\n",
    "src/main.c": '#include <stdio.h>\n#include "util.h"\n\nint main(void) { return util(); }\n',
  },
  "c-quoted": {
    "src/stdio.h": "int local_printf(void);\n",
    "src/main.c": '#include "stdio.h"\n\nint main(void) { return local_printf(); }\n',
  },
  cpp: {
    "src/cstdio.h": "int local_printf();\n",
    "include/util.hpp": "int util();\n",
    "src/main.cpp": '#include <cstdio.h>\n#include "util.hpp"\n\nint main() { return util(); }\n',
  },
  cobol: {
    ".gitnexusignore": "!vendor/\n",
    "copybooks/CUSTREC.cpy": REC("CUST"),
    "vendor/EXTERNAL.cpy": REC("EXT"),
    "src/PROG.cbl": cobol("EXTERNAL", "CUSTREC"),
  },
  "cobol-uppercase": {
    "copybooks/CUSTREC.CPY": REC("CUST"),
    "src/PROG.cbl": cobol("CUSTREC"),
  },
  "cobol-sibling": {
    "copybooks/OTHER.cpy": REC("OTH"),
    "src/CUSTREC.cpy": REC("CUST"),
    "src/PROG.cbl": cobol("CUSTREC"),
  },
  "go-plain": {
    "internal/models/user.go": go("models", "type User struct{}"),
    "main.go": go("main", "func main() { _ = models.User{} }", ["myproject/internal/models"]),
  },
};

export const ITEMS = {
  kotlin: [{ repo: "kotlin", no: [`${KT}/app/App.kt -> ${KT}/testing/Assert.kt`], yes: [`${KT}/app/App.kt -> ${KT}/model/User.kt`] }],
  "kotlin-shared-root": [{ repo: "kotlin-shared-root", no: [`${KT}/app/App.kt -> ${KT}/gson/Gson.kt`], yes: [`${KT}/app/App.kt -> ${KT}/model/User.kt`] }],
  go: [
    { repo: "go", no: ["internal/models/user.go", "internal/audit/log.go", "internal/encoding/json/json.go"].map((f) => `main.go -> ${f}`), yes: ["main.go -> internal/store/store.go"] },
    { repo: "go-v2", yes: ["main.go -> internal/models/user.go"] }],
  "go-monorepo": [{ repo: "go-monorepo", no: ["services/api/main.go -> services/api/internal/queue/queue.go"], yes: ["services/api/main.go -> services/api/internal/models/user.go"] }],
  php: [{ repo: "php", no: ["lib/Legacy/Missing.php", "lib/Support/Collection.php", "lib/Helpers/format.php"].map((f) => `app/Main.php -> ${f}`), yes: ["app/Main.php -> app/Models/User.php"] }],
  "php-autoload-forms": [
    { repo: "php-dev", yes: ["src/Main.php -> src/Models/User.php", "src/Main.php -> lib/Extra/Tool.php", "tests/UserTest.php -> tests/Support/Factory.php"] },
    { repo: "php-classmap", yes: ["src/Main.php -> src/Models/User.php"] },
    { repo: "php-fallback-dir", yes: ["src/Acme/Main.php -> src/Acme/Models/User.php"] }],
  "php-monorepo": [{ repo: "php-monorepo", no: ["packages/admin/src/Kernel.php -> packages/admin/src/Legacy/Missing.php"], yes: ["src/Main.php -> packages/admin/src/Http/Controller.php", "packages/admin/src/Kernel.php -> packages/admin/src/Http/Controller.php"] }],
  ruby: [{ repo: "ruby", no: ["lib/main.rb -> lib/generators.rb"], yes: ["lib/main.rb -> lib/app/models/user.rb", "lib/main.rb -> lib/helper.rb"] }],
  "ruby-hyphen-gem": [{ repo: "ruby-hyphen", no: ["lib/main.rb -> lib/types.rb"] }],
  "ruby-local-gems": [
    { repo: "ruby-path-gem", yes: ["lib/main.rb -> engines/my_engine/lib/my_engine.rb"] },
    { repo: "ruby-own-gem", yes: ["lib/mygem.rb -> lib/mygem/version.rb"] }],
  "ruby-monorepo": [{ repo: "ruby-monorepo", no: ["packages/a/lib/main.rb -> packages/a/lib/generators.rb"], yes: ["packages/b/lib/main.rb -> packages/b/lib/reports/daily.rb"] }],
  dart: [{ repo: "dart", no: ["lib/main.dart -> lib/http.dart"], yes: ["lib/main.dart -> lib/models.dart", "lib/main.dart -> lib/util.dart"] }],
  "dart-monorepo": [{ repo: "dart-monorepo", no: ["packages/ui/lib/ui.dart -> packages/ui/lib/http.dart", "packages/ui/lib/ui.dart -> packages/ui/lib/models.dart"], yes: ["packages/ui/lib/ui.dart -> packages/core/lib/models.dart"] }],
  swift: [{ repo: "swift", no: ["Sources/App/main.swift -> Sources/Foundation/Thing.swift", "Sources/App/main.swift -> Sources/Alamofire/Session.swift"], yes: ["Sources/App/main.swift -> Sources/Models/User.swift"] }],
  "swift-monorepo": [{ repo: "swift-monorepo", no: ["src/Shell/Sources/Shell/Shell.swift -> src/Net/Sources/Foundation/Thing.swift"], yes: ["src/Shell/Sources/Shell/Shell.swift -> src/Net/Sources/Net/Client.swift"] }],
  "c-cpp": [
    { repo: "c", no: ["src/main.c -> src/stdio.h"], yes: ["src/main.c -> include/util.h"] },
    { repo: "cpp", no: ["src/main.cpp -> src/cstdio.h"], yes: ["src/main.cpp -> include/util.hpp"] }],
  "c-quoted-own": [{ repo: "c-quoted", yes: ["src/main.c -> src/stdio.h"] }],
  cobol: [{ repo: "cobol", no: ["src/PROG.cbl -> vendor/EXTERNAL.cpy"], yes: ["src/PROG.cbl -> copybooks/CUSTREC.cpy"] }],
  "cobol-kept": [
    { repo: "cobol-uppercase", yes: ["src/PROG.cbl -> copybooks/CUSTREC.CPY"] },
    { repo: "cobol-sibling", yes: ["src/PROG.cbl -> src/CUSTREC.cpy"] }],
  "no-manifest": [
    { repo: "ruby-plain", yes: ["lib/main.rb -> lib/helpers/format.rb"] },
    { repo: "php-plain", yes: ["src/Main.php -> src/Models/User.php"] },
    { repo: "go-plain", yes: ["main.go -> internal/models/user.go"] },
    { repo: "swift-plain", yes: ["Sources/App/main.swift -> Sources/Models/User.swift"] }],
};
