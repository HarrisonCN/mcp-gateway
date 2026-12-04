import { isAbsolute } from 'node:path';
import { z } from 'zod';

export const RuntimeTrustConfigSchema = z.object({ settingsFile: z.string().max(4096).refine(isAbsolute) }).strict();
