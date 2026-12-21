// Vault paths are relative, "/"-separated, with no leading or trailing slash. The root is "/".

export function normalizePath(path: string): string {
  let p = path.replace(/\\/g, "/").replace(/\u00a0|\u202f/g, " ");
  p = p.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
  p = p.normalize("NFC");
  return p === "" ? "/" : p;
}

export function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "/" : path.slice(0, i);
}

export function extname(name: string): string {
  const i = name.lastIndexOf(".");
  return i <= 0 ? "" : name.slice(i + 1);
}

export function stripExtension(name: string): string {
  const ext = extname(name);
  return ext ? name.slice(0, -(ext.length + 1)) : name;
}

export function joinPath(dir: string, name: string): string {
  return dir === "/" || dir === "" ? name : `${dir}/${name}`;
}

/** Obsidian hides any file or folder whose name starts with "." (including the config folder). */
export function isHiddenPath(path: string): boolean {
  return path.split("/").some((part) => part.startsWith("."));
}
