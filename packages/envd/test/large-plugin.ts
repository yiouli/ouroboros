/** A project plugin (design §5.10) for examples/large-stack, which plugins.test.ts loads. */
import type { EnvPlugin } from "@pixie/envd/plugin";

const plugin: EnvPlugin = {
  name: "large",
};

export default plugin;
