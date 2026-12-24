/** Above this size, only a few messages or attachments are in memory at once. */
const LARGE_BYTES = 1024 * 1024;

/** Which places something of this size needs. */
export const placesFor = (size: number) => (size > LARGE_BYTES ? 'large' : 'small');
