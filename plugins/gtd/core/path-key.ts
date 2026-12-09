/** Case- and normalization-insensitive key for comparing vault paths. */
export const pathKey = (value: string) => value.normalize('NFC').toLocaleLowerCase('und');
