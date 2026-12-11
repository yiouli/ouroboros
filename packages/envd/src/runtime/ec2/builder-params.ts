/** Operator config `builders.<region>` (spec-reference.md), with its defaults applied; apart from the builder's code, so reading the config loads no AWS SDK. */
export interface BuilderParams {
  region: string;
  instance_type: string;
  /** The disk of each build's VM, its only one (GH-983). */
  root_gb: number;
  /** A data volume left by a builder kept between builds, before GH-983, is held this long past its last renewal (design §12.5). */
  abandon_days: number;
  subnets: string[];
  security_group: string;
  instance_profile: string;
  ami: { owner: string; name: string } | string;
  max_parallel_builds: number;
  /** Builder VMs of instance_type kept bootstrapped and stopped, never used, for builds to start (GH-983); 0 keeps none. */
  pool_size: number;
}

export const BUILDER_DEFAULTS = { instance_type: "m7i.4xlarge", root_gb: 60, abandon_days: 14, instance_profile: "pixie-envd-builder", pool_size: 0 } as const;
/** Ubuntu 24.04, for the builder and every environment VM. */
export const BUILDER_AMI = { owner: "099720109477", name: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*" } as const;
