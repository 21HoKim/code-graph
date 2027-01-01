/** A few letters that stand for plain data: where they are the same, so is the data. Node-only. */
import * as crypto from 'crypto';

export const digestOf = (data: unknown, letters = 16): string => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, letters);
