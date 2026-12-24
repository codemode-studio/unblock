declare module "vite-plus/test" {
  interface TaskMeta {
    inOrder?: boolean;
  }
}

/** Options for tests that build on the ones before them: one CI shard runs all of a file's. */
export const IN_ORDER = { meta: { inOrder: true } };
