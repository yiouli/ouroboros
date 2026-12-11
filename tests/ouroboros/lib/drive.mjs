// The plugin-session driver lives in the engine (packages/ouroboros-engine, bundled as
// plugins/ouroboros/bin/ob-engine). The e2e suites drive sessions with the same copy.
export { drive, summarize } from "../../../plugins/ouroboros/bin/ob-engine";
