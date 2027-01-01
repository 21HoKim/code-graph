// Cases of codegraph/file-ending in a file named after a language: it is about that one, and may name its files.
export const isPackage = (f: string): boolean => f.endsWith('/__init__.py') || /__main__\.py$/.test(f);
