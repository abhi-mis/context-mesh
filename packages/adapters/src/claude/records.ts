import { z } from 'zod';

/**
 * Loose schemas for the subset of the Claude Code transcript format we consume.
 *
 * Anthropic documents this format as internal and subject to change between versions, so we
 * validate only the fields we use, tolerate unknown ones, and skip records that do not fit.
 */
const timestamp = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)))
  .transform((value) => new Date(value).toISOString());

const contentBlock = z.looseObject({ type: z.string() });

const conversationBase = {
  uuid: z.string().min(1),
  timestamp,
  cwd: z.string().optional(),
  gitBranch: z.string().optional(),
  version: z.string().optional(),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
};

export const ConversationRecordSchema = z.discriminatedUnion('type', [
  z.looseObject({
    ...conversationBase,
    type: z.literal('user'),
    message: z.looseObject({ content: z.union([z.string(), z.array(contentBlock)]) }),
  }),
  z.looseObject({
    ...conversationBase,
    type: z.literal('assistant'),
    message: z.looseObject({
      content: z.union([z.string(), z.array(contentBlock)]),
      model: z.string().optional(),
    }),
  }),
]);
export type ConversationRecord = z.infer<typeof ConversationRecordSchema>;

export const RecordTypeSchema = z.looseObject({ type: z.string() });
export const AiTitleSchema = z.looseObject({ aiTitle: z.string().min(1) });
export const CustomTitleSchema = z.looseObject({ customTitle: z.string().min(1) });

export const HeaderSchema = z.looseObject({
  cwd: z.string().min(1),
  gitBranch: z.string().optional(),
  version: z.string().optional(),
});

export const TextBlockSchema = z.looseObject({ text: z.string() });
export const ToolUseBlockSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
});
export const ToolResultBlockSchema = z.looseObject({
  tool_use_id: z.string(),
  is_error: z.boolean().nullish(),
  content: z.union([z.string(), z.array(contentBlock)]).optional(),
});
