// A small shop repo that eval scenarios share, with a committed ouroboros profile.
export const SHOP_PROFILE = `schema_version: 1
core:
  project: { name: shop, repo: acme/shop }
  source_control:
    trunk: main
    protected_branches: [main]
    ticket: { pattern: '^SHOP-[0-9]+', fallback: NOTICKET }
    checks:
      lint: 'true'
      typecheck: 'true'
      test: 'node --test <path>'
      package_from_path: everything is one package
skills:
  z-source-control-create-pr:
    commit: { types: [feat, fix, chore, refactor, test, docs], header_max: 72, trailers: none }
  z-verification-code-review:
    sections:
      backend: '^src/api/'
      database: '^db/migrations/|\\.sql$'
      frontend: '^web/'
      testing: '\\.test\\.js$'
`;

export const SHOP = {
  ".ouroboros/profile.yaml": SHOP_PROFILE,
  ".gitignore": ".ouroboros/profile.local.yaml\nnode_modules/\n",
  "package.json": JSON.stringify({ name: "shop", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
  "src/cart.js": "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n",
  "README.md": "# Shop\n\nA tiny shop for tests.\n",
};
