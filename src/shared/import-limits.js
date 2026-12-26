export const MAX_IMPORT_BYTES = 256 * 1024;
// JSON.stringify can encode one control byte as six ASCII bytes. Reserve 8 KiB
// for the four field names, status sets and the surrounding request object.
export const MAX_IMPORT_BODY_BYTES = 6 * MAX_IMPORT_BYTES + 8 * 1024;
