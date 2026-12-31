// A calibration file can reference datasets captured on another platform.
export function basename(path) {
  return (path || '').split(/[\\/]/).pop();
}

export function childPath(folder, name) {
  const separator = folder.includes('\\') ? '\\' : '/';
  return folder.replace(/[\\/]+$/, '') + separator + name;
}
