// What an account may hold. Limits belong to the owner of a project and apply
// to that project. Going over one never deletes or hides anything: it only
// stops adding more, which is also what happens when a paid account lapses.

export type PlanName = 'free' | 'paid';
export type Limits = {
  /** Projects an account can own. */
  projects: number;
  /** Files in one project. */
  files: number;
  /** Bytes of text in one project. */
  bytes: number;
  /** People who can edit one project, the owner included. Viewers are not counted. */
  editors: number;
};

export const PLANS: Record<PlanName, Limits> = {
  free: { projects: 5, files: 100, bytes: 2 * 1024 * 1024, editors: 3 },
  paid: { projects: 100, files: 5000, bytes: 5 * 1024 * 1024, editors: 200 },
};

export const megabytes = (bytes: number): string => `${Math.round(bytes / 1024 / 1024 * 10) / 10} MB`;
