import { z } from 'zod';

/**
 * How a project was identified. A `git-remote` identity is strong evidence but not
 * proof: remotes get renamed, forked and reused. An explicit `mapping` always wins.
 */
export const ProjectIdentityKindSchema = z.enum([
  'mapping',
  'git-remote',
  'git-root',
  'local-path',
]);
export type ProjectIdentityKind = z.infer<typeof ProjectIdentityKindSchema>;

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  identityKind: ProjectIdentityKindSchema,
  identityKey: z.string().min(1),
});
export type Project = z.infer<typeof ProjectSchema>;

/** One local checkout. Several repositories (clones) may belong to one project. */
export const RepositorySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  rootPath: z.string().min(1),
  /** Normalized remote; never contains credentials. */
  remoteKey: z.string().nullable(),
});
export type Repository = z.infer<typeof RepositorySchema>;
