// The little of Cloudflare's runtime that worker/index.ts names.
declare module 'cloudflare:workers' {
  export class DurableObject {
    constructor(ctx: unknown, env: unknown);
  }
}
